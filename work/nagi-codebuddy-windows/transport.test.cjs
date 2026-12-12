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
  return { root, run };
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
