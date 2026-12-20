import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const PLUGIN_ROOT = process.env.NAGI_TEST_PLUGIN_DIR || path.join(REPO_ROOT, 'plugin');

const { createDefaultConfig, saveConfig } = await import(
  `file:///${path.join(PLUGIN_ROOT, 'scripts', 'lib', 'config-store.mjs').replaceAll('\\', '/')}`
);
const {
  connectHostBridge,
  detectHttpFallback,
  extractInitialOpenAiState,
  hasOpenAiBridge,
  isDashboardSnapshot,
  normalizeOpenAiToolResult,
} = await import(
  `file:///${path.join(PLUGIN_ROOT, 'mcp', 'ui-src', 'components', 'host-bridge.js').replaceAll('\\', '/')}`
);

function startMcpServer({ env = {} } = {}) {
  const serverPath = path.join(PLUGIN_ROOT, 'mcp', 'server.mjs');
  const cleanEnv = { ...process.env };
  delete cleanEnv.NAGI_IS_SUBAGENT;
  delete cleanEnv.NAGI_PANEL_HTTP_FALLBACK;
  delete cleanEnv.NAGI_ENABLE_LEGACY_TOOLS;

  const child = spawn(process.execPath, [serverPath], {
    env: { ...cleanEnv, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let buf = '';
  let stderr = '';
  const pending = new Map();
  let nextId = 1;

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4096);
  });

  const rejectAllPending = (err) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(err);
    }
  };

  child.once('exit', (code, signal) => {
    rejectAllPending(new Error(`MCP server exited early (code=${code}, signal=${signal}): ${stderr}`));
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });

  const rpc = (method, params = {}, timeoutMs = 8000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const notify = (method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  const init = async ({ capabilities = {}, clientInfo = { name: 'codex-mcp-client', version: '0.179.0' } } = {}) => {
    const res = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities, clientInfo });
    notify('notifications/initialized', {});
    return res;
  };

  const close = () =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }
      child.once('exit', () => resolve());
      try {
        child.kill();
      } catch {
        resolve();
      }
    });

  return { child, rpc, notify, init, close };
}

function makeServerEnv(dir, extra = {}) {
  const configPath = path.join(dir, 'team-config.json');
  saveConfig(createDefaultConfig(), { configPath, teamMdPath: path.join(dir, 'team.md'), syncAgentsRules: false });
  return {
    NAGI_NO_AUTO_BROWSER: '1',
    NAGI_TEAM_CONFIG_PATH: configPath,
    NAGI_TEAM_MD_PATH: path.join(dir, 'team.md'),
    NAGI_RUNTIME_DIR: path.join(dir, 'runtime'),
    NAGI_USAGE_LEDGER_PATH: path.join(dir, 'ledger.json'),
    NAGI_HEALTH_PATH: path.join(dir, 'health.json'),
    NAGI_CODEX_SESSIONS_DIR: path.join(dir, 'codex-sessions'),
    ...extra,
  };
}

test('Codex MCP Apps metadata: tools/list, private gateways & resources expose dual bindings', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-codex-meta-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srv = startMcpServer({ env: makeServerEnv(dir) });
  t.after(() => srv.close());

  await srv.init({
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    clientInfo: { name: 'codex-mcp-client', version: '0.179.0' },
  });

  const listed = await srv.rpc('tools/list');
  const openTool = listed.tools.find((x) => x.name === 'open_nagi_team_panel');
  assert.ok(openTool);
  assert.equal(openTool._meta?.ui?.resourceUri, 'ui://nagi-team/control-panel.html');
  assert.equal(openTool._meta?.['ui/resourceUri'], 'ui://nagi-team/control-panel.html');
  assert.equal(openTool._meta?.['openai/outputTemplate'], 'ui://nagi-team/control-panel.html');
  assert.equal(openTool._meta?.['openai/widgetAccessible'], true);
  assert.deepEqual(
    (openTool._meta?.['com.google.antigravity/ui']?.entrypoints || []).map((e) => e.type),
    ['aux_pane', 'global'],
  );

  for (const gw of ['nagi_config_manage', 'nagi_registry_ops', 'nagi_runtime_ops', 'nagi_arena_ops']) {
    const tool = listed.tools.find((x) => x.name === gw);
    assert.ok(tool, `${gw} must be listed`);
    assert.equal(tool._meta?.['openai/visibility'], 'private', `${gw} must declare openai/visibility=private`);
    assert.equal(tool._meta?.['openai/widgetAccessible'], true, `${gw} must be widgetAccessible`);
  }
  const hudTool = listed.tools.find((x) => x.name === 'nagi_toggle_hud');
  assert.equal(hudTool?._meta?.['openai/widgetAccessible'], true);

  const resList = await srv.rpc('resources/list');
  const uiRes = resList.resources.find((r) => r.uri === 'ui://nagi-team/control-panel.html');
  assert.ok(uiRes);
  assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');
  assert.equal(uiRes._meta?.['openai/widgetPrefersBorder'], false);

  const readRes = await srv.rpc('resources/read', { uri: 'ui://nagi-team/control-panel.html' });
  assert.equal(readRes.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.equal(readRes.contents[0]._meta?.['openai/widgetPrefersBorder'], false);

  // Codex WITH compatible MIME io.modelcontextprotocol/ui should NOT launch external HTTP fallback
  const openRes = await srv.rpc('tools/call', { name: 'open_nagi_team_panel', arguments: { tab: 'agents' } });
  assert.notEqual(openRes.isError, true);
  assert.ok(openRes.structuredContent?.config);
  assert.ok(openRes.structuredContent?.quotas);
  assert.equal(openRes.structuredContent?.initialTab, 'agents');
  assert.equal(openRes.structuredContent?.localPanel, undefined);
  assert.equal(openRes._meta?.ui?.resourceUri, 'ui://nagi-team/control-panel.html');
  assert.equal(openRes._meta?.['openai/outputTemplate'], 'ui://nagi-team/control-panel.html');

  // Invalid tab is ignored by server allowlist
  const badTabRes = await srv.rpc('tools/call', { name: 'open_nagi_team_panel', arguments: { tab: 'evil-tab' } });
  assert.equal(badTabRes.structuredContent?.initialTab, undefined);
});

test('Incompatible UI MIME types trigger HTTP fallback & concurrent opens share one port', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-codex-mime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srv = startMcpServer({ env: makeServerEnv(dir) });
  t.after(() => srv.close());

  await srv.init({
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['application/json'] } } },
    clientInfo: { name: 'codex-mcp-client', version: '0.179.0' },
  });

  const [res1, res2] = await Promise.all([
    srv.rpc('tools/call', { name: 'open_nagi_team_panel', arguments: {} }),
    srv.rpc('tools/call', { name: 'open_nagi_team_panel', arguments: {} }),
  ]);
  assert.ok(res1.structuredContent?.localPanel?.baseUrl);
  assert.equal(res1.structuredContent.localPanel.baseUrl, res2.structuredContent.localPanel.baseUrl);
  assert.match(res1.content?.[0]?.text || '', /enable_mcp_apps = true/);

  // Long-lived ?token= query param must be rejected; only one-time launch code works
  const htmlRes = await fetch(res1.structuredContent.localPanel.url);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /name="nagi-panel-http-mode"\s+content="1"/);
  const token = html.match(/name="nagi-panel-token"\s+content="([^"]+)"/)?.[1];
  assert.ok(token);
  const queryTokRes = await fetch(`${res1.structuredContent.localPanel.baseUrl}/?token=${encodeURIComponent(token)}`);
  assert.equal(queryTokRes.status, 403, 'long-lived token in URL query must be rejected');
});

test('NAGI_PANEL_HTTP_FALLBACK=1 does not falsely claim missing UI capability; =0 suppresses auto fallback', { timeout: 15000 }, async (t) => {
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-codex-force1-'));
  t.after(() => fs.rmSync(dir1, { recursive: true, force: true }));
  const srv1 = startMcpServer({ env: makeServerEnv(dir1, { NAGI_PANEL_HTTP_FALLBACK: '1' }) });
  t.after(() => srv1.close());
  await srv1.init({
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
    clientInfo: { name: 'codex-mcp-client', version: '0.179.0' },
  });
  const forcedRes = await srv1.rpc('tools/call', { name: 'open_nagi_team_panel', arguments: {} });
  assert.ok(forcedRes.structuredContent?.localPanel?.url);
  assert.doesNotMatch(forcedRes.content?.[0]?.text || '', /未声明兼容的内嵌/);

  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-codex-force0-'));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true }));
  const srv2 = startMcpServer({ env: makeServerEnv(dir2, { NAGI_PANEL_HTTP_FALLBACK: '0' }) });
  t.after(() => srv2.close());
  await srv2.init({ capabilities: {}, clientInfo: { name: 'codex_cli', version: '0.179.0' } });
  const suppressedRes = await srv2.rpc('tools/call', { name: 'open_nagi_team_panel', arguments: {} });
  assert.ok(suppressedRes.structuredContent?.config);
  assert.equal(suppressedRes.structuredContent?.localPanel, undefined);
});

test('Subagent isolation blocks panel launch, HUD toggle, active probes & quota refresh', { timeout: 15000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-codex-sub-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srv = startMcpServer({ env: makeServerEnv(dir, { NAGI_IS_SUBAGENT: '1' }) });
  t.after(() => srv.close());

  await srv.init({ capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0.179.0' } });
  const readRes = await srv.rpc('resources/read', { uri: 'ui://nagi-team/control-panel.html' });
  const token = readRes.contents[0].text.match(/name="nagi-panel-token"\s+content="([^"]+)"/)?.[1];
  assert.ok(token);

  await assert.rejects(srv.rpc('tools/call', { name: 'open_nagi_team_panel', arguments: {} }), /403|防递归/);
  await assert.rejects(srv.rpc('tools/call', { name: 'nagi_toggle_hud', arguments: { enabled: true } }), /403|防递归/);
  await assert.rejects(
    srv.rpc('tools/call', { name: 'nagi_config_manage', arguments: { action: 'refresh_quotas', payload: {}, panelToken: token } }),
    /403|防递归/,
  );
  await assert.rejects(
    srv.rpc('tools/call', { name: 'nagi_registry_ops', arguments: { op: 'probe_model', payload: { routeId: 'codebuddy/hy4flash-free' }, panelToken: token } }),
    /403|防递归/,
  );
  await assert.rejects(
    srv.rpc('tools/call', { name: 'nagi_registry_ops', arguments: { op: 'scan_ofm_models', payload: {}, panelToken: token } }),
    /403|防递归/,
  );
});

test('host-bridge: nested error preservation, snapshot guard, MCP cancellation & late window.openai', async () => {
  // HTTP detection requires loopback host or server-injected meta marker
  const nonLoopback = { location: { protocol: 'https:', hostname: 'example.com' } };
  nonLoopback.self = nonLoopback;
  nonLoopback.top = nonLoopback;
  assert.equal(detectHttpFallback(nonLoopback, null), false);

  const loopback = { location: { protocol: 'http:', hostname: '127.0.0.1' } };
  loopback.self = loopback;
  loopback.top = loopback;
  assert.equal(detectHttpFallback(loopback, null), true);

  assert.equal(hasOpenAiBridge({ openai: { callTool: async () => ({}) } }), true);
  const validSnap = { config: { tasks: [], models: [], revision: 2 }, quotas: { ofm: {} }, summary: {} };
  assert.equal(isDashboardSnapshot(validSnap), true);
  assert.equal(isDashboardSnapshot({ config: {}, quotas: {} }), false);
  assert.equal(isDashboardSnapshot({ isError: true }), false);

  // Nested object isError MUST remain isError: true
  const nestedErr = normalizeOpenAiToolResult({
    result: { isError: true, content: [{ type: 'text', text: '保存失败' }] },
  });
  assert.equal(nestedErr.isError, true);
  assert.equal(nestedErr.structuredContent, undefined);
  assert.equal(nestedErr.content?.[0]?.text, '保存失败');

  // Double-nested JSON string isError MUST remain isError: true
  const doubleNestedErr = normalizeOpenAiToolResult({
    result: { result: JSON.stringify({ isError: true, error: 'denied' }) },
  });
  assert.equal(doubleNestedErr.isError, true);
  assert.equal(doubleNestedErr.structuredContent, undefined);
  assert.equal(doubleNestedErr.content?.[0]?.text, 'denied');

  // Outer empty content[] MUST NOT mask nested isError
  const maskedErr = normalizeOpenAiToolResult({
    content: [],
    result: { isError: true, error: 'masked' },
  });
  assert.equal(maskedErr.isError, true);
  assert.equal(maskedErr.content?.[0]?.text, 'masked');

  // JSON-stringified isError MUST remain isError: true
  const strErr = normalizeOpenAiToolResult({
    result: JSON.stringify({ isError: true, content: [{ type: 'text', text: '鉴权拒绝' }] }),
  });
  assert.equal(strErr.isError, true);
  assert.equal(strErr.structuredContent, undefined);

  // Empty toolOutput does NOT mask valid toolResponseMetadata
  const extracted = extractInitialOpenAiState({
    openai: {
      toolOutput: {},
      toolResponseMetadata: { mcp_tool_result: { structuredContent: validSnap } },
    },
  });
  assert.deepEqual(extracted, validSnap);

  // MCP timeout closes stale app and detects late-injected window.openai
  let closed = false;
  const fakeWin = { self: {}, top: {}, location: { protocol: 'about:' } };
  const lateInjectTimer = setTimeout(() => {
    fakeWin.openai = { theme: 'dark', displayMode: 'inline', callTool: async () => ({}) };
  }, 15);
  const bridge1 = await connectHostBridge({
    app: {
      connect: () => new Promise(() => {}),
      close: async () => { closed = true; },
    },
    win: fakeWin,
    mcpConnectTimeoutMs: 60,
  });
  clearTimeout(lateInjectTimer);
  assert.equal(closed, true);
  assert.equal(bridge1.mode, 'openai');
  assert.equal(bridge1.hostContext?.theme, 'dark');

  // MCP connected with empty capabilities ({}) prefers window.openai when available
  let closedEmptyCaps = false;
  const bridge2 = await connectHostBridge({
    app: {
      connect: async () => {},
      close: async () => { closedEmptyCaps = true; },
      getHostCapabilities: () => ({}),
      getHostContext: () => ({ theme: 'light' }),
    },
    win: fakeWin,
  });
  assert.equal(closedEmptyCaps, true);
  assert.equal(bridge2.mode, 'openai');

  // MCP connected with serverTools: {} keeps mcp-app even if window.openai exists
  const bridge2b = await connectHostBridge({
    app: {
      connect: async () => {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light' }),
    },
    win: fakeWin,
  });
  assert.equal(bridge2b.mode, 'mcp-app');

  // MCP connected with serverTools: false and NO window.openai enters disconnected
  const bridge2c = await connectHostBridge({
    app: {
      connect: async () => {},
      close: async () => {},
      getHostCapabilities: () => ({ serverTools: false }),
      getHostContext: () => ({}),
    },
    win: { self: {}, top: {}, location: { protocol: 'about:' } },
  });
  assert.equal(bridge2c.mode, 'disconnected');

  // When both MCP and OpenAI are unavailable, mode is explicitly disconnected
  const bridge3 = await connectHostBridge({
    app: { connect: () => new Promise(() => {}) },
    win: { self: {}, top: {}, location: { protocol: 'about:' } },
    mcpConnectTimeoutMs: 30,
  });
  assert.equal(bridge3.mode, 'disconnected');
  assert.ok(bridge3.connectError);
});
