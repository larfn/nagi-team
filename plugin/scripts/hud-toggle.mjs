import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_TEAM_MD_PATH,
  applyProfileById,
  mutateConfigLocked,
} from './lib/config-store.mjs';
import { DEFAULT_RUNTIME_DIR } from './lib/resilience.mjs';
import { killActiveRun, listActiveRuns } from './lib/run-tracker.mjs';
import { cycleActiveAccount, listAccounts, setActiveAccount } from './lib/cb-account-pool.mjs';

function runHudAction(args) {
  const [action, value] = args;
  if (action === '--profile' && args.length === 2) {
    const { config, blocked } = applyProfileById(value, {
      beforePersist: next => !next.enabled && listActiveRuns().length > 0,
    });
    if (blocked) throw new Error('还有运行中的任务，请先优雅停机');
    return { profileId: config.activeProfileId, revision: config.revision };
  }
  if (action === '--switch-cb-slot' && args.length <= 2) {
    if (value) return { activeSlot: setActiveAccount(value).id };
    // P2-06: Atomic single-lock cycle avoids read-then-write races across concurrent HUD clicks.
    const slots = listAccounts();
    if (slots.length < 2) throw new Error('没有其他托管槽位');
    return { activeSlot: cycleActiveAccount().id };
  }
  if (action === '--kill-all' && args.length === 1) {
    const runs = listActiveRuns();
    const results = runs.map(run => killActiveRun(run.runId));
    const remaining = new Set(listActiveRuns().map(run => run.runId));
    return { count: results.length, pending: runs.filter(run => remaining.has(run.runId)).length };
  }
  if (args.length) throw new Error('无效的 HUD 操作或参数');
  const next = mutateConfigLocked(
    (cfg) => {
      const runs = listActiveRuns(DEFAULT_RUNTIME_DIR);
      if (cfg.enabled && !cfg.draining && runs.length > 0) {
        cfg.draining = true;
      } else if (cfg.draining) {
        cfg.draining = false;
        cfg.enabled = true;
      } else {
        cfg.enabled = !cfg.enabled;
        cfg.draining = false;
      }
      return cfg;
    },
    {
      configPath: DEFAULT_CONFIG_PATH,
      teamMdPath: DEFAULT_TEAM_MD_PATH,
      syncMarkdown: true,
      syncAgentsRules: true,
    },
  );
  return { enabled: next.enabled, draining: next.draining, revision: next.revision };
}

try {
  process.stdout.write(JSON.stringify({ ok: true, ...runHudAction(process.argv.slice(2)) }) + '\n');
} catch (err) {
  process.stderr.write(`${err?.message || String(err)}\n`);
  process.exit(err?.code === 'NAGI_CONFIG_CORRUPT_PROTECTED' ? 2 : 1);
}
