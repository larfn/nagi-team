import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const plugin = process.env.NAGI_TEST_PLUGIN_DIR ||
  ['../../plugin/', '../nagi-team/'].map(p => fileURLToPath(new URL(p, import.meta.url))).find(p => fs.existsSync(p));
const url = name => pathToFileURL(path.join(plugin, name)).href;
const { runDagDispatch } = await import(url('scripts/lib/dag-runner.mjs'));
const { ofmAttemptUsage } = await import(url('scripts/nagi-dispatch.mjs'));
const { splitNetworkRuns, renderAgentNetwork, bindAgentNetworkEvents, contextSegments, attemptProgress } =
  await import(url('mcp/ui-src/components/agent-network.js'));

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-network-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('DAG snapshots and redacted handoffs, write waits, relay and finish', async t => {
  const root = temp(t);
  const parent = process.env.NAGI_PARENT_RUN_ID;
  delete process.env.NAGI_PARENT_RUN_ID;
  t.after(() => { if (parent !== undefined) process.env.NAGI_PARENT_RUN_ID = parent; });
  const outDir = path.join(root, 'batch');
  const writer = { prompt: 'write', mode: 'rw', scope: ['src'] };
  const snapshots = [];
  await runDagDispatch({ tasks: [
    { ...writer, id: 'A' }, { ...writer, id: 'B', scope: ['src/x'] },
    { id: 'C', dependsOn: ['A'], prompt: '{{deps.A.answer}}' },
  ] }, {
    runtimeDir: root, outDir, skipLiveConfigCheck: true,
    dispatchFn: async ({ runId }) => {
      const file = path.join(root, 'active-runs', runId.slice(0, -2) + '.json');
      snapshots.push(JSON.parse(fs.readFileSync(file)).nodes);
      return { ok: true, content: 'private', redactedContent: 'safe sk-abcdefghijklmnopqr',
        attempts: [{ route: 'first', errorCategory: 'timeout' }, { route: 'second', outputTokens: 4 }] };
    },
  });
  const events = fs.readFileSync(path.join(outDir, 'collab-events.jsonl'), 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(events.filter(e => e.type === 'dispatch').length, 3);
  assert.equal(events.filter(e => e.type === 'finish').length, 3);
  assert.equal(events.find(e => e.type === 'write_wait').blockedBy, 'A');
  assert.equal(events.find(e => e.type === 'relay').errorCategory, 'timeout');
  const preview = events.find(e => e.type === 'handoff').preview;
  assert.match(preview, /safe/);
  assert.doesNotMatch(preview, /private|abcdefghijkl/);
  assert.equal(snapshots[0].find(n => n.id === 'B').writeBlockedBy, 'A');
  const a = snapshots.at(-1).find(n => n.id === 'A');
  assert.ok(a.startedAt && a.finishedAt && a.relayCount === 1);
  assert.equal(a.contextBreakdown.output, 4);
  assert.ok(snapshots.at(-1).find(n => n.id === 'C').contextBreakdown.inject > 0);
});

test('MCP collab uses panel authorization, bounded JSONL and result roots', { timeout: 12000 }, async t => {
  const root = temp(t);
  const dir = path.join(root, 'runs', 'demo');
  fs.mkdirSync(path.join(dir, 'nodes', 'A'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nodes', 'A', 'ticket.md'), 'node A ticket');
  fs.writeFileSync(path.join(dir, 'batch-summary.json'), '{"ok":true}');
  fs.writeFileSync(path.join(dir, 'collab-events.jsonl'), 'bad\n{"type":"finish"}\n' + '\n'.repeat(4100) + '{}');
  const worker = new Worker(new URL(url('mcp/server.mjs')), {
    stdin: true, stdout: true, env: { ...process.env, USERPROFILE: root, NAGI_RUNTIME_DIR: root,
      NAGI_IS_SUBAGENT: '0', NAGI_TEAM_CONFIG_PATH: path.join(root, 'config.json') },
  });
  t.after(() => worker.terminate());
  const lines = createInterface({ input: worker.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const reply = JSON.parse((await lines.next()).value);
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'network', version: '1' } });
  worker.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.equal((await rpc('tools/list', {})).tools.length, 10);
  const ui = await rpc('resources/read', { uri: 'ui://nagi-team/control-panel.html' });
  const token = ui.contents[0].text.match(/name="nagi-panel-token" content="([a-f0-9]+)"/)[1];
  const read = (payload, panelToken = token) => rpc('tools/call', {
    name: 'nagi_runtime_ops', arguments: { op: 'get_dag_collab', payload, panelToken },
  });
  await assert.rejects(read({ batchId: 'demo' }, 'invalid'), /403/);
  await assert.rejects(read({ batchId: '../demo' }), /runId/);
  await assert.rejects(read({ outDir: path.parse(dir).root }), /允许范围/);
  await assert.rejects(read({ batchId: 'demo', includeTicket: true, nodeId: '../A' }), /节点/);
  const ticket = await read({ batchId: 'demo', includeTicket: true, nodeId: 'A' });
  assert.equal(ticket.content[1].text, 'node A ticket');
  for (const payload of [{ batchId: 'demo' }, { outDir: dir }]) {
    const { summary, events } = (await read(payload)).structuredContent;
    assert.equal(summary.ok, true);
    assert.deepEqual(events, [{ type: 'finish' }]);
  }
});

test('single graph, horizontal tabs, compact tree and click highlights ancestors and descendants only', () => {
  const nodes = [{ id: 'A' }, { id: 'B', dependsOn: ['A'] }, { id: 'C', dependsOn: ['B'] }, { id: 'D', dependsOn: ['A'] }];
  const { standaloneRuns } = splitNetworkRuns([
    { runId: 'one', channel: 'dag' }, { runId: 'one-B' }, { runId: 'oneMore' },
    { runId: 'two', channel: 'dag' }, { runId: 'two-A' },
  ]);
  assert.deepEqual(standaloneRuns, [{ runId: 'oneMore' }]);
  const uiState = {};
  const options = { uiState, dagBatches: [{ runId: 'one', nodes }, { runId: 'two', nodes: [{ id: 'other' }] }],
    allRuns: [{ runId: 'one-B' }], standaloneRuns: [{ runId: 'solo' }] };
  const html = renderAgentNetwork(options);
  assert.equal(html.match(/data-an-tab=/g).length, 3);
  assert.equal(html.match(/data-an-id=/g).length, 4);
  assert.doesNotMatch(html, /other/);
  const network = { dataset: { current: 'one' } };
  bindAgentNetworkEvents({ querySelector: () => network }, {
    onSelectNode(selectedId, batchId) { Object.assign(uiState, { selectedId, batchId }); },
    onSwitchBatch(batchId) { uiState.batchId = batchId; },
  });
  const click = dataset => network.onclick({ target: { closest: () => ({ dataset }) } });
  click({ anId: 'B' });
  const compact = renderAgentNetwork({ ...options, compact: true });
  assert.equal(compact.match(/an-card linked/g).length, 3);
  assert.match(compact, /agent-network compact/);
  assert.match(compact, /data-an-kill="one-B"/);
  assert.doesNotMatch(compact, /<svg/);
  click({ anTab: 'two' });
  assert.equal(renderAgentNetwork(options).match(/data-an-id=/g).length, 1);
});

test('five segments clamp empty and overflowing windows', () => {
  const split = contextBreakdown => contextSegments({ contextBreakdown });
  assert.deepEqual(split({ contextWindow: 0 }), [0, 0, 0, 0, 0]);
  assert.deepEqual(split({ contextWindow: 10, prompt: 8, inject: 6, output: 3 }), [8, 2, 0, 0, 0]);
  assert.deepEqual(split({ contextWindow: 10, prompt: 1, inject: 2, cache: 3, output: 1 }), [1, 2, 3, 1, 3]);
});

test('child telemetry merges into the live unified attempt and resets on relay', async t => {
  const root = temp(t);
  const { createActiveRun } = await import(url('scripts/lib/run-tracker.mjs'));
  const previous = process.env.NAGI_PARENT_RUN_ID;
  delete process.env.NAGI_PARENT_RUN_ID;
  try {
    const run = createActiveRun({ runId: 'test-run', channel: 'unified', contextBreakdown: { prompt: 10 } }, root);
    run.update({ route: 'first', attemptIndex: 1 });
    process.env.NAGI_PARENT_RUN_ID = run.runId;
    const child = createActiveRun({ channel: 'codex' }, root);
    child.update({ liveUsage: { outputTokens: 10 }, liveCredits: 2, writeBlockedBy: 'B' });
    const read = () => JSON.parse(fs.readFileSync(run.filePath));
    assert.equal(read().liveUsage.outputTokens, 10);
    assert.equal(read().liveCredits, 2);
    assert.equal(read().writeBlockedBy, 'B');
    assert.equal(read().contextBreakdown.prompt, 10);
    child.cleanup();
    run.update({ route: 'second', attemptIndex: 2 });
    assert.equal(read().liveUsage, null);
    assert.equal(read().relayCount, 1);
    assert.deepEqual(read().relayChain, ['first', 'second']);
    run.cleanup();
  } finally {
    if (previous === undefined) delete process.env.NAGI_PARENT_RUN_ID;
    else process.env.NAGI_PARENT_RUN_ID = previous;
  }
});

test('selected DAG and child kill buttons target distinct runs and suppress repeated clicks', () => {
  const uiState = { batchId: 'second', selectedId: 'A' };
  const render = () => renderAgentNetwork({ uiState, dagBatches: [{ runId: 'first' }, { runId: 'second' }],
    allRuns: [{ runId: 'second-A' }], standaloneRuns: [{ runId: 'solo' }] });
  const network = {};
  const killed = [];
  bindAgentNetworkEvents({ querySelector: () => network }, { onKillRun(id) { killed.push(id); } });
  for (const [id, label] of [['second', '终止此 DAG'], ['second-A', '终止']]) {
    const click = () => {
      const match = render().match(new RegExp('data-an-kill="(' + id + ')"( disabled)?>([^<]+)'));
      assert.equal(match[3], match[2] ? '终止中…' : label);
      network.onclick({ target: { closest: () => ({ dataset: { anKill: match[1] }, disabled: !!match[2] }) } });
    };
    click();
    uiState.killingRunId = id;
    click();
  }
  assert.deepEqual(killed, ['second', 'second-A']);
  uiState.batchId = '@solo';
  assert.doesNotMatch(render(), /终止此 DAG/);
});

test('handoff redacts a key before the injection budget splits it', async t => {
  const root = temp(t);
  const outDir = path.join(root, 'boundary');
  const suffix = '\n... [已截断，完整见 节点目录]';
  const prefix = 'x'.repeat(100 - suffix.length - 10) + ' ';
  const answer = prefix + 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
  let injected;
  await runDagDispatch({ maxUpstreamChars: 100, tasks: [
    { id: 'A', prompt: 'source' }, { id: 'B', dependsOn: ['A'], prompt: '{{deps.A.answer}}' },
  ] }, { runtimeDir: root, outDir, skipLiveConfigCheck: true, dispatchFn: async ({ runId, prompt }) => {
    if (runId.endsWith('-B')) injected = prompt;
    return { ok: true, content: answer, redactedContent: answer };
  } });
  assert.ok(injected.includes(prefix + 'sk-abcdef' + suffix));
  const event = fs.readFileSync(path.join(outDir, 'collab-events.jsonl'), 'utf8')
    .trim().split(/\r?\n/).map(JSON.parse).find(e => e.type === 'handoff');
  assert.equal(event.chars, 100);
  assert.equal(event.truncated, true);
  assert.ok(event.preview.startsWith(prefix) && event.preview.length <= event.chars);
  assert.doesNotMatch(event.preview, /sk-|abcdef/);
});

test('network escapes labels and only displays finite attempt counters', () => {
  const payload = '<img src=x onerror=alert(1)>';
  const html = renderAgentNetwork({ dagBatches: [
    { runId: 'first', nodes: [{ id: 'A', label: payload }] }, { runId: payload, totalCandidates: payload },
  ] });
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
  assert.match(html, /DAG #2 \(0\/0\)/);
  for (const value of [payload, NaN, Infinity, -4, null]) {
    assert.equal(attemptProgress({ attemptIndex: value, totalCandidates: 3 }), ' 0/3');
    assert.equal(attemptProgress({ totalCandidates: value }), '');
  }
  assert.equal(attemptProgress({ attemptIndex: 2, totalCandidates: 3 }), ' 2/3');
});

test('exact OFM cache count survives adaptation and completed DAG snapshots', async t => {
  const root = temp(t);
  const parent = process.env.NAGI_PARENT_RUN_ID;
  delete process.env.NAGI_PARENT_RUN_ID;
  t.after(() => { if (parent !== undefined) process.env.NAGI_PARENT_RUN_ID = parent; });
  const usage = { inputTokens: 980, cachedInputTokens: 731, outputTokens: 17 };
  const attempt = ofmAttemptUsage({ usage });
  assert.deepEqual(attempt, usage);
  assert.equal(ofmAttemptUsage({}).cachedInputTokens, 0);
  assert.equal(contextSegments({ liveUsage: usage })[2], 731);
  let completed;
  await runDagDispatch({ tasks: [
    { id: 'A', prompt: 'source' }, { id: 'B', dependsOn: ['A'], prompt: 'next' },
  ] }, { runtimeDir: root, outDir: path.join(root, 'cache'), skipLiveConfigCheck: true,
    dispatchFn: async ({ runId }) => {
      if (runId.endsWith('-B')) {
        const file = path.join(root, 'active-runs', runId.slice(0, -2) + '.json');
        completed = JSON.parse(fs.readFileSync(file)).nodes.find(n => n.id === 'A');
      }
      return { ok: true, content: 'done', attempts: [{ route: 'our-free-model/test', ...attempt }] };
    },
  });
  assert.equal(contextSegments(completed)[2], 731);
});

test('built network and standalone grid', () => {
  const html = fs.readFileSync(process.env.NAGI_UI_HTML || path.join(plugin, 'mcp/ui/dist/app.html'), 'utf8');
  assert.match(html, /\.agent-network/);
  assert.match(html, /\.active-runs-grid/);
});
