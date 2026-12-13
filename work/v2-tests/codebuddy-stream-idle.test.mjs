import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const pluginScripts = path.join(
  process.env.NAGI_TEST_PLUGIN_DIR ||
    path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team'),
  'scripts',
);

function stream(t, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-cb-stream-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const pkg = path.join(root, '.agents/nagi-team-runtime/codebuddy/node_modules/@tencent-ai/codebuddy-code');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'mock.cjs' }));
  fs.writeFileSync(path.join(pkg, 'mock.cjs'), [
    "require('node:fs').readFileSync(0);",
    "const send = event => console.log(JSON.stringify(event));",
    "const wrap = event => send({ type: 'stream_event', event });",
    "const json = partial_json => wrap({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json } });",
    "const finish = () => send({ type: 'result', result: 'done' });",
    body,
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'task.md'), 'Write report.md');
  const run = spawnSync(process.execPath, [
    path.join(pluginScripts, 'codebuddy-text.cjs'), '--stream', '--workspace-rw',
    '--task', 'task.md', '--model', 'minimax-m4', '--out-dir', 'out',
    '--idle-seconds', '1', '--timeout-seconds', '6',
  ], {
    cwd: root, timeout: 15000, encoding: 'utf8', windowsHide: true,
    env: {
      ...process.env, USERPROFILE: root, NAGI_RUNTIME_DIR: root, NAGI_PARENT_RUN_ID: '',
      NAGI_TEAM_CONFIG_PATH: path.join(root, 'config.json'),
      NAGI_USAGE_LEDGER_PATH: path.join(root, 'ledger.json'),
      NAGI_CB_MAX_STREAM_BYTES: '4194304',
    },
  });
  assert.ifError(run.error);
  const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  assert.ok(fs.existsSync(path.join(root, 'out/status.json')), run.stderr);
  return { run, status: read('out/status.json'), result: read('out/result.json'), ledger: read('ledger.json').recent[0] };
}

test('Write JSON keeps idle alive across escaped Markdown and split escape sequences', t => {
  const { run, status, result } = stream(t, String.raw`
    const content = '\r\n'.repeat(50) + '\t'.repeat(60) + '\\'.repeat(80) + '"'.repeat(60)
      + '\n' + '|:---:'.repeat(40) + '|\n' + '-'.repeat(100)
      + Array.from({length: 3000}, (_, i) => '\n| ' + i + ' | report row |').join('');
    const args = JSON.stringify({file_path:'report.md', content});
    for (let i = 0; i < 805; i += 7) json(args.slice(i, i + 7));
    setTimeout(() => json(args.slice(805, 20000)), 400);
    setTimeout(() => json(args.slice(20000, 40000)), 800);
    setTimeout(() => json(args.slice(40000)), 1200);
    setTimeout(finish, 1600);
  `);
  assert.equal(run.status, 0, run.stderr || status.errorCategory);
  assert.ok(Number.isFinite(status.firstOutputMs));
  assert.equal(result.result, 'done');
});

test('tool block start, assistant tool use and user result each extend idle', t => {
  const { run } = stream(t, `
    const tool = { type: 'tool_use', name: 'Write', id: 'w' };
    setTimeout(() => wrap({type:'content_block_start', content_block:tool}), 600);
    setTimeout(() => send({type:'assistant', message:{content:[tool]}}), 1200);
    setTimeout(() => send({type:'user', message:{content:[{type:'tool_result', tool_use_id:'w'}]}}), 1800);
    setTimeout(finish, 2400);
  `);
  assert.equal(run.status, 0, run.stderr);
});

function checkInterruptedUsage({ status, ledger }) {
  for (const record of [status, ledger]) {
    assert.equal(record.inputTokens, 1300);
    assert.equal(record.outputTokens, 530);
  }
  assert.equal(status.actualCredits, 16.48);
  assert.equal(ledger.wastedCredits, 16.48);
}

test('whitespace, invalid fragments and system usage updates cannot prevent idle timeout', t => {
  const attempt = stream(t, String.raw`
    json('{"content":"unfinished');
    setInterval(() => {
      send({type:'system', subtype:'usage_update', _meta:{'codebuddy.ai/turnUsage':{
        total:{credits:16.48, usage:{input_tokens:1300, output_tokens:530}}
      }}});
      json(' \t\n'); json(null); json({}); console.log('{"incomplete":');
      send({type:'system', subtype:'heartbeat'});
      wrap({type:'content_block_start', content_block:{type:'text'}});
      send({type:'tool_use', name:'Write'});
      send({type:'assistant', message:{content:[], usage:{input_tokens:0, output_tokens:0}}});
    }, 80);
  `);
  assert.equal(attempt.run.status, 124);
  assert.equal(attempt.status.timeoutStage, 'idle');
  assert.equal(attempt.result.result, '');
  checkInterruptedUsage(attempt);
});

test('periodic JSON across deltas trips the fuse and preserves assistant usage', t => {
  const attempt = stream(t, `
    send({type:'assistant', message:{content:[], usage:{input_tokens:1300, output_tokens:530}},
      _meta:{'codebuddy.ai/sessionCost':{total:{credits:16.48}}}});
    for (const c of '复读'.repeat(30)) json(c);
    finish();
  `);
  assert.notEqual(attempt.run.status, 0);
  assert.equal(attempt.status.errorCategory, 'degenerate-output');
  assert.equal(attempt.status.hasFinalResult, false);
  checkInterruptedUsage(attempt);
});

test('a turn-limit diagnostic on stderr is surfaced only for failed attempts', t => {
  const failed = stream(t, "console.error('Max turns (8) exceeded'); process.exitCode = 1;");
  assert.equal(failed.status.errorMessage, 'Max turns (8) exceeded');
  const success = stream(t, "send({type:'result', result:'Fix Max turns (8) exceeded'});");
  assert.equal(success.run.status, 0);
  assert.equal(success.status.errorMessage, undefined);
});
