const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const launcher = path.resolve(process.argv[2] ?? path.join(__dirname, 'codebuddy-text.cjs'));

function fixture(t, mockBody) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-codebuddy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const pkg = path.join(profile, '.agents/nagi-team-runtime/codebuddy/node_modules/@tencent-ai/codebuddy-code');
  fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: { codebuddy: 'bin/codebuddy' } }));
  fs.writeFileSync(path.join(pkg, 'bin/codebuddy'), mockBody);
  const env = { ...process.env, USERPROFILE: profile };
  const run = (...args) => spawnSync(process.execPath, [launcher, ...args], {
    cwd: root, env, encoding: 'utf8', timeout: 20000,
  });
  return { root, run, env };
}

test('preserves UTF-8 stdin, blank line, tail, flags, and resume ID', (t) => {
  const { root, run } = fixture(t, `
    const { readFileSync } = require('node:fs');
    process.stdout.write(JSON.stringify({ type: 'result', args: process.argv.slice(2), stdin: readFileSync(0, 'utf8') }));
    console.error('UTF-8 stderr 中文');
  `);
  const task = '首行「派单」\r\n\r\n保留引号 " 与反斜杠 \\\r\nNAGI-TAIL-5821\r\n';
  fs.writeFileSync(path.join(root, 'task.md'), task, 'utf8');
  const result = run('--task', 'task.md', '--model', 'hy4flash-free', '--out-dir', 'attempt 1',
    '--max-turns', '2', '--resume', 'original-session');
  assert.equal(result.status, 0, result.stderr);
  const out = path.join(root, 'attempt 1');
  const actual = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
  assert.equal(actual.stdin, task);
  assert.deepEqual(actual.args, ['-p', '--model=hy4flash-free', '--output-format=json',
    '--permission-mode=dontAsk', '--strict-mcp-config', '--tools=', '--max-turns=2', '--resume=original-session']);
  assert.match(fs.readFileSync(path.join(out, 'stderr.log'), 'utf8'), /UTF-8 stderr 中文/);
  const status = JSON.parse(fs.readFileSync(path.join(out, 'status.json'), 'utf8'));
  assert.equal(status.state, 'exited');
  assert.equal(status.cliExitCode, 0);
  assert.equal(status.hasFinalResult, true);
  assert.ok(status.startedAt && status.finishedAt);
  assert.notEqual(run('--task', 'task.md', '--model', 'hy4flash-free', '--out-dir', 'attempt 1').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8')).stdin, task);
});

test('bounds an unresponsive process and preserves the failure evidence', (t) => {
  const { root, run } = fixture(t, 'setInterval(() => {}, 1000);');
  fs.writeFileSync(path.join(root, 'task.md'), '离线探针');
  const result = run('--task', 'task.md', '--model', 'hy4flash-free', '--out-dir', 'timeout', '--timeout-seconds', '1');
  assert.equal(result.status, 124, result.stderr);
  const status = JSON.parse(fs.readFileSync(path.join(root, 'timeout/status.json'), 'utf8'));
  assert.equal(status.state, 'timed-out');
  assert.equal(status.timeoutSeconds, 1);
  assert.equal(status.hasFinalResult, false);
  assert.ok(status.startedAt && status.finishedAt);
  assert.equal(fs.statSync(path.join(root, 'timeout/result.json')).size, 0);
});

test('file mode supplies only direct file tools and confines the permission hook', (t) => {
  const { root, run } = fixture(t, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const settings = fs.readFileSync(args[args.indexOf('--settings') + 1], 'utf8');
    process.stdout.write(JSON.stringify({ args, settings, root: process.env.NAGI_CODEBUDDY_WORKSPACE }));
  `);
  fs.mkdirSync(path.join(root, 'input'));
  fs.mkdirSync(path.join(root, 'output'));
  fs.mkdirSync(path.join(root, 'other'));
  fs.writeFileSync(path.join(root, 'input/source.txt'), '离线探针');
  fs.symlinkSync(path.join(root, 'other'), path.join(root, 'output/junction'), 'junction');
  const result = run('--task', 'input/source.txt', '--model', 'hy4flash-free', '--out-dir', 'file-run', '--workspace-files');
  assert.equal(result.status, 0, result.stderr);
  const invocation = JSON.parse(fs.readFileSync(path.join(root, 'file-run/result.json'), 'utf8'));
  assert.equal(invocation.root.toLowerCase(), fs.realpathSync(root).toLowerCase());
  assert.ok(invocation.args.includes('--tools=Read,Write,Edit'));
  assert.ok(invocation.args.includes('--setting-sources='));
  assert.ok(invocation.args.includes('--permission-mode=dontAsk'));
  const settings = JSON.parse(invocation.settings);
  assert.deepEqual(settings.permissions.deny, ['Bash', 'PowerShell', 'mcp__*']);
  assert.equal(settings.permissions.disableBypassPermissionsMode, 'disable');
  assert.ok(settings.hooks.PreToolUse.length > 0);
  const hook = path.join(path.dirname(launcher), 'codebuddy-file-policy.cjs');
  const decision = (tool, file) => {
    const check = spawnSync(process.execPath, [hook], { encoding: 'utf8',
      env: { ...process.env, NAGI_CODEBUDDY_WORKSPACE: root },
      input: JSON.stringify({ cwd: root, tool_name: tool, tool_input: { file_path: file } }),
    });
    assert.equal(check.status, 0, check.stderr);
    return JSON.parse(check.stdout).hookSpecificOutput.permissionDecision;
  };
  assert.equal(decision('Read', 'input/source.txt'), 'allow');
  assert.equal(decision('Write', 'output/new.txt'), 'allow');
  assert.equal(decision('Edit', 'output/new.txt'), 'allow');
  assert.equal(decision('Edit', 'input/source.txt'), 'deny');
  assert.equal(decision('Write', 'other/escape.txt'), 'deny');
  assert.equal(decision('Read', 'other/escape.txt'), 'deny');
  assert.equal(decision('Write', 'output/junction/escape.txt'), 'deny');
  assert.equal(decision('Write', 'output/new.txt:stream'), 'deny');
  const misplaced = run('--task', 'input/source.txt', '--model', 'hy4flash-free',
    '--out-dir', 'output/attempt', '--workspace-files');
  assert.notEqual(misplaced.status, 0);
  assert.match(misplaced.stderr, /日志目录/);
});

test('workspace-rw allows project reads, exact files and directory writes without staging', (t) => {
  const { root, run } = fixture(t, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const settings = JSON.parse(fs.readFileSync(args[args.indexOf('--settings') + 1]));
    const { NAGI_CODEBUDDY_WORKSPACE, NAGI_CODEBUDDY_ALLOW_SCOPES, NAGI_CODEBUDDY_POLICY_MODE } = process.env;
    console.log(JSON.stringify({ args, settings, env: {
      NAGI_CODEBUDDY_WORKSPACE, NAGI_CODEBUDDY_ALLOW_SCOPES, NAGI_CODEBUDDY_POLICY_MODE
    }}));
  `);
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'other'));
  fs.writeFileSync(path.join(root, 'task.md'), '普通项目');
  fs.writeFileSync(path.join(root, 'other/input.txt'), 'read me');
  fs.symlinkSync(path.join(root, 'other'), path.join(root, 'src/link'), 'junction');
  const base = ['--task', 'task.md', '--model', 'hy4flash-free', '--out-dir', 'logs'];
  assert.notEqual(run(...base, '--workspace-files').status, 0);
  const result = run(...base, '--workspace-rw', '--allow-scope', 'src', '--allow-scope', 'a.txt');
  assert.equal(result.status, 0, result.stderr);
  const { args, settings, env } = JSON.parse(fs.readFileSync(path.join(root, 'logs/result.json')));
  assert.equal(env.NAGI_CODEBUDDY_POLICY_MODE, 'workspace-rw');
  assert.deepEqual(JSON.parse(env.NAGI_CODEBUDDY_ALLOW_SCOPES), ['src', 'a.txt']);
  assert.ok(args.includes('--tools=Read,Write,Edit'));
  assert.deepEqual(settings.permissions.deny, ['Bash', 'PowerShell', 'mcp__*']);
  const hook = path.join(path.dirname(launcher), 'codebuddy-file-policy.cjs');
  const check = (tool, file, expected, overrides = {}) => {
    const res = spawnSync(process.execPath, [hook], {
      encoding: 'utf8', env: { ...process.env, ...env, ...overrides },
      input: JSON.stringify({ cwd: root, tool_name: tool, tool_input: { file_path: file } }),
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, expected, tool + ' ' + file);
  };
  check('Read', 'other/input.txt', 'allow');
  for (const file of ['.env', 'src/.env.local', 'src/server.KEY', 'cert.pem', 'bundle.p12',
    'id_rsa', 'id_ed25519', 'credentials-dev.json', '.git/config', '.npmrc', 'src/.aws/config']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), 'fixture');
    check('Read', file, 'deny');
  }
  for (const file of ['.git/config', 'node_modules/pkg/file.js', 'src/.GIT/index', 'src/node_modules/foo']) {
    check('Write', file, 'deny', { NAGI_CODEBUDDY_ALLOW_SCOPES: '[]' });
    check('Edit', file, 'deny', { NAGI_CODEBUDDY_ALLOW_SCOPES: JSON.stringify([file]) });
  }
  check('Read', 'missing.txt', 'deny');
  check('Read', 'src', 'deny');
  check('Write', 'a.txt', 'allow');
  check('Edit', path.join(root, 'src/new/ok.js'), 'allow');
  for (const file of ['a.txt.old', 'a.txt/nested', 'src2/new', '../escape', 'src/../task.md',
    'src/link/new', 'src/NUL.txt', 'src/file:ads', 'src/COM1']) check('Write', file, 'deny');
  for (const tool of ['Bash', 'PowerShell', 'mcp__fs']) check(tool, 'a.txt', 'deny');
  check('Write', 'other/new', 'allow', { NAGI_CODEBUDDY_ALLOW_SCOPES: '[]' });
  check('Write', '../escape', 'deny', { NAGI_CODEBUDDY_ALLOW_SCOPES: '[]' });
  check('Write', 'a.txt', 'deny', { NAGI_CODEBUDDY_ALLOW_SCOPES: 'bad' });
  check('Write', 'newdir/test.js', 'allow', { NAGI_CODEBUDDY_ALLOW_SCOPES: '["newdir/"]' });
  check('Write', 'src/link/new', 'deny', { NAGI_CODEBUDDY_ALLOW_SCOPES: '["src/link/new"]' });
});

function streamFixture(t, body, maxBytes) {
  const { root, run, env } = fixture(t, `
    const fs = require('node:fs');
    const prompt = fs.readFileSync(0, 'utf8');
    const send = (event) => console.log(JSON.stringify(event));
    const delta = (text) => send({type:'stream_event', event:{type:'content_block_delta', delta:{type:'text_delta', text}}});
    ${body}
  `);
  fs.writeFileSync(path.join(root, 'task.md'), '回答问题');
  if (maxBytes) env.NAGI_CB_MAX_STREAM_BYTES = String(maxBytes);
  const res = run('--task', 'task.md', '--model', 'hy4flash-free', '--out-dir', 'out',
    '--stream', '--idle-seconds', '1', '--timeout-seconds', '6');
  const out = path.join(root, 'out');
  const read = (file) => JSON.parse(fs.readFileSync(path.join(out, file)));
  assert.ok(fs.existsSync(path.join(out, 'status.json')), res.stderr);
  return { res, out, status: read('status.json'), result: read('result.json') };
}

test('stream cuts off periodic deltas and variable pseudo-tool loops, even with a success result', (t) => {
  for (const body of [
    'for (const c of "复读".repeat(25)) delta(c);',
    'delta("abc ".repeat(25));',
    'delta(\'Read">\'.repeat(50));',
    'for (let i = 0; i < 20; i++) send({type:"thinking_delta", thinking:"<tool_calls:" + i});',
    'send({type:"assistant",message:{content:[{text:"<tool_calls>".repeat(12)}]}});',
  ]) {
    const { status, res, result, out } = streamFixture(t, body + `
      send({type:"result",result:"false success"}); setInterval(() => {}, 1000);
    `);
    assert.notEqual(res.status, 0);
    assert.equal(status.errorCategory, 'degenerate-output', res.stderr);
    assert.equal(status.hasFinalResult, false);
    assert.equal(result.is_error, true);
    assert.equal(fs.existsSync(path.join(out, 'answer.md')), false);
  }
});

test('stream byte cap applies before logging, including an unterminated multibyte line', (t) => {
  const { res, status, out } = streamFixture(t, `
    send({type:'result',result:'too early'});
    process.stdout.write('中'.repeat(100));
  `, 200);
  assert.notEqual(res.status, 0);
  assert.equal(status.errorCategory, 'degenerate-output');
  assert.equal(status.hasFinalResult, false);
  assert.ok(fs.statSync(path.join(out, 'stream.jsonl')).size <= 200);
});

test('stream permits long Markdown rules and 25-column table separators across deltas', (t) => {
  const markdown = [
    ...['-', '=', '*', '_'].map((c) => c.repeat(80)),
    '|' + '---|'.repeat(25),
    '|' + ':---:|'.repeat(25),
  ].join('\r\n');
  const { res, status, result } = streamFixture(t, `
    const text = ${JSON.stringify(markdown)};
    for (let i = 0; i < text.length; i += 13) delta(text.slice(i, i + 13));
    send({type:'result',result:text});
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(status.hasFinalResult, true);
  assert.equal(result.result, markdown);
});

test('assistant snapshots and final results do not trigger periodic delta checks', (t) => {
  const { res, result } = streamFixture(t, `
    const text = 'abcdefgh'.repeat(30);
    send({type:'assistant',message:{content:[{type:'text',text}]}});
    send({type:'result',result:text});
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(result.result, 'abcdefgh'.repeat(30));
});

test('assistant snapshots and result do not double-count short runs of identical deltas', (t) => {
  const { res, status } = streamFixture(t, `
    const text = 'abc '.repeat(24);
    delta(text);
    send({type:'assistant',message:{content:[{type:'text',text}]}});
    send({type:'result',result:text});
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(status.hasFinalResult, true);
});

test('empty deltas, tool events and assistant snapshots do not keep an idle stream alive', (t) => {
  const { res, status } = streamFixture(t, `
    setInterval(() => {
      delta('  '); send({type:'thinking_delta',thinking:''}); send({type:'content_block_start'});
      send({type:'tool_use', name:'Read'}); send({type:'assistant',message:{content:[]}});
    }, 80);
  `);
  assert.equal(res.status, 124, res.stderr);
  assert.equal(status.timeoutStage, 'idle');
  assert.equal(status.firstOutputMs, undefined);
  assert.ok(Date.parse(status.finishedAt) - Date.parse(status.startedAt) < 4000);
});

test('real thinking and text deltas extend idle time, ro prompt explicitly forbids tools', (t) => {
  const { res, result } = streamFixture(t, `
    setTimeout(() => send({type:'thinking_delta',thinking:'分析中'}), 500);
    setTimeout(() => delta('回答'), 1150);
    setTimeout(() => send({type:'result',result:prompt}), 1750);
  `);
  assert.equal(res.status, 0, res.stderr);
  assert.match(result.result, /没有任何文件或终端工具.*Read.*Glob.*Bash.*伪工具调用/);
});
