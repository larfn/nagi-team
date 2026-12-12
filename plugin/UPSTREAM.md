# Upstream
Nagi Studio: https://github.com/nagi-studio/skills
Revision: 80c8cae1ff2da9ff95d03f7c306a4307aa7ecb7b
Components: skills/rookie/team and skills/rookie/setup-team.
Local adjustments (v2.0.0):
- Switched primary orchestrator to Antigravity and added Codex CLI as a first-class subagent (`codex-dispatch.mjs`).
- Pruned DSH Our Free Model to strictly verified usable models only, with direct-Kilo fallback when local OFM gateway is offline.
- Added unified timeout/idle watchdog, error classification, circuit-breaker cooldown (`health-state.json`), and ordered `--fallback` across Codex, CodeBuddy, and OFM dispatchers.
- Removed `prove-it`, `verify-pptx.py`, and heavy self-verification contracts in favor of weak acceptance (skim-to-deliver).
