import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { runDagDispatch } from './lib/dag-runner.mjs';

async function main() {
  const { values } = parseArgs({
    options: {
      spec: { type: 'string' },
      'max-concurrency': { type: 'string' },
      'out-dir': { type: 'string' },
      'fail-fast': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  if (!values.spec) {
    throw new Error('请通过 --spec <dag.json> 指定 DAG 任务规范文件');
  }
  const raw = fs.readFileSync(path.resolve(values.spec), 'utf8').replace(/^\uFEFF/, '');
  const spec = JSON.parse(raw);
  if (values['max-concurrency']) spec.maxConcurrency = Number(values['max-concurrency']);
  if (values['fail-fast']) spec.failFast = true;

  const res = await runDagDispatch(spec, {
    outDir: values['out-dir'] || null,
    dryRun: values['dry-run'] === true,
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`${res.ticketMarkdown}\n`);
  }
  process.exitCode = res.exitCode;
}

const isEntrypoint = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isEntrypoint) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exitCode = 1;
  });
}
