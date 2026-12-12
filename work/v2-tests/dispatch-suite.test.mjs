import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const pluginScripts = path.join(
  process.env.NAGI_TEST_PLUGIN_DIR ||
    path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team'),
  'scripts',
);

const resilience = await import(`file:///${path.join(pluginScripts, 'lib', 'resilience.mjs').replaceAll('\\', '/')}`);
const ofm = await import(`file:///${path.join(pluginScripts, 'ofm-dispatch.mjs').replaceAll('\\', '/')}`);
const codexMod = await import(`file:///${path.join(pluginScripts, 'codex-dispatch.mjs').replaceAll('\\', '/')}`);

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
