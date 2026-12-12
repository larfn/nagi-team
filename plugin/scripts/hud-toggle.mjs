import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_TEAM_MD_PATH,
  mutateConfigLocked,
} from './lib/config-store.mjs';
import { DEFAULT_RUNTIME_DIR } from './lib/resilience.mjs';
import { listActiveRuns } from './lib/run-tracker.mjs';

try {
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
  process.stdout.write(JSON.stringify({ ok: true, enabled: next.enabled, draining: next.draining, revision: next.revision }) + '\n');
} catch (err) {
  process.stderr.write(`${err?.message || String(err)}\n`);
  process.exit(err?.code === 'NAGI_CONFIG_CORRUPT_PROTECTED' ? 2 : 1);
}
