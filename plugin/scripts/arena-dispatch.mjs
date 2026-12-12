import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runArenaRace } from './lib/arena-runner.mjs';

async function main() {
  const { values } = parseArgs({
    options: {
      task: { type: 'string' },
      'route-a': { type: 'string' },
      'route-b': { type: 'string' },
      'out-dir': { type: 'string' },
      'timeout-seconds': { type: 'string', default: '120' },
      'task-type': { type: 'string', default: '' },
      'ignore-config': { type: 'boolean', default: false },
      label: { type: 'string', default: '' },
    },
  });

  if (!values.task || !values['route-a'] || !values['route-b']) {
    console.error('参数错误：需要 --task、--route-a 和 --route-b。');
    process.exit(2);
  }
  const prompt = fs.readFileSync(values.task, 'utf8');
  const record = await runArenaRace({
    prompt,
    routeA: values['route-a'],
    routeB: values['route-b'],
    label: values.label,
    timeoutSeconds: Number(values['timeout-seconds']) || 120,
    ignoreConfig: values['ignore-config'],
    taskType: values['task-type'],
  });

  if (values['out-dir']) {
    fs.mkdirSync(values['out-dir'], { recursive: true });
    fs.writeFileSync(path.join(values['out-dir'], 'arena.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    if (record.sideA?.content) fs.writeFileSync(path.join(values['out-dir'], 'reply-a.txt'), record.sideA.content, 'utf8');
    if (record.sideB?.content) fs.writeFileSync(path.join(values['out-dir'], 'reply-b.txt'), record.sideB.content, 'utf8');
  }

  console.log(
    JSON.stringify({
      arenaId: record.arenaId,
      fasterSide: record.fasterSide,
      speedDeltaMs: record.speedDeltaMs,
      similarityPct: record.diff.similarityPct,
      sideA: { route: record.sideA.route, ok: record.sideA.ok, durationMs: record.sideA.durationMs, chars: record.sideA.chars },
      sideB: { route: record.sideB.route, ok: record.sideB.ok, durationMs: record.sideB.durationMs, chars: record.sideB.chars },
    }),
  );
  if (!record.sideA.ok && !record.sideB.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch((err) => {
    console.error(err.message || String(err));
    process.exitCode = 1;
  });
}
