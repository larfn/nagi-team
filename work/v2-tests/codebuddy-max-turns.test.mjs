import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const pluginScripts = path.join(
  process.env.NAGI_TEST_PLUGIN_DIR ||
    path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'nagi-team'),
  'scripts',
);

const { createDefaultConfig } = await import(pathToFileURL(path.join(pluginScripts, 'lib', 'config-store.mjs')));
const { runUnifiedDispatch } = await import(pathToFileURL(path.join(pluginScripts, 'nagi-dispatch.mjs')));

function codeBuddyDispatch(t, mock) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-cb-turns-'));
  const { USERPROFILE, NAGI_CB_MAX_TURNS, NAGI_PARENT_RUN_ID } = process.env;
  const previous = { USERPROFILE, NAGI_CB_MAX_TURNS, NAGI_PARENT_RUN_ID };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const cwd = path.join(root, 'project');
  const configPath = path.join(root, 'config.json');
  const pkg = path.join(root, '.agents/nagi-team-runtime/codebuddy/node_modules/@tencent-ai/codebuddy-code');
  fs.mkdirSync(cwd);
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(createDefaultConfig()));
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ bin: 'mock.cjs' }));
  fs.writeFileSync(path.join(pkg, 'mock.cjs'), mock);
  process.env.USERPROFILE = root;
  delete process.env.NAGI_PARENT_RUN_ID;
  return (mode, override) => {
    if (override === undefined) delete process.env.NAGI_CB_MAX_TURNS;
    else process.env.NAGI_CB_MAX_TURNS = override;
    return runUnifiedDispatch({
      prompt: '分析这些文件', taskType: 'standard-code', force: true, routes: ['codebuddy/hy4flash-free'],
      mode, cwd, configPath, runtimeDir: path.join(root, 'runtime'), healthPath: path.join(root, 'health.json'),
      ledgerPath: path.join(root, 'ledger.json'), teamMdPath: path.join(root, 'team.md'),
    });
  };
}

test('unified CodeBuddy forwards mode defaults and only positive integer overrides', async t => {
  const run = codeBuddyDispatch(t, `
    const turns = process.argv.find(a => a.startsWith('--max-turns='));
    console.log(JSON.stringify({ type: 'result', result: turns }));
  `);
  for (const [mode, override, expected] of [
    ['rw', undefined, 24], ['ro', undefined, 2],
    ['rw', '36', 36], ['ro', '7', 7],
    ['rw', '0', 24], ['rw', '8.5', 24], ['ro', '3x', 2],
  ]) {
    const res = await run(mode, override);
    assert.equal(res.ok, true, res.ticketMarkdown);
    assert.equal(res.content, '--max-turns=' + expected);
  }
});

test('CodeBuddy turn exhaustion reaches status, attempt and ticket summary', async t => {
  const run = codeBuddyDispatch(t, `
    console.log(JSON.stringify({
      type: 'result', subtype: 'error_during_execution', is_error: true,
      errors: ['Max turns (24) exceeded'],
    }));
  `);
  const res = await run('rw');
  assert.equal(res.ok, false);
  const status = JSON.parse(fs.readFileSync(path.join(res.outDir, 'attempt-1/status.json'), 'utf8'));
  for (const message of [status.errorMessage, res.attempts[0].errorMessage, res.ticket.summary]) {
    assert.match(message, /Max turns \(24\) exceeded/);
  }
});
