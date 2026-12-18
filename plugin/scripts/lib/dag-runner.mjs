import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DEFAULT_CONFIG_PATH,
  DEFAULT_TEAM_MD_PATH,
  DEFAULT_USAGE_LEDGER_PATH,
  evaluateQuotaPolicy,
  isModelActive,
  isSameOriginAsMaster,
  loadConfig,
  loadUsageLedger,
  matchTaskRouteHint,
  resolveTaskBudgetMode,
} from './config-store.mjs';
import { DEFAULT_HEALTH_PATH, DEFAULT_RUNTIME_DIR, loadHealth, orderRoutesByHealth } from './resilience.mjs';
import { createDefaultRoutingPolicy, filterRoutesByStickyAvoidance } from './route-learning.mjs';
import { collectAllQuotas } from './quota-probe.mjs';
import { createActiveRun, deriveTaskLabel, killActiveRun, recordDispatchTrace } from './run-tracker.mjs';
import { finalizeDrainIfIdle, runUnifiedDispatch } from '../nagi-dispatch.mjs';

import { redactText } from './redactor.mjs';

function appendCollabEvent(batchDir, event) {
  try {
    const file = path.join(batchDir, 'collab-events.jsonl');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink > 1)) return;
    fs.appendFileSync(file,
      JSON.stringify({ ts: new Date().toISOString(), ...event }) + '\n');
  } catch { /* Optional telemetry. */ }
}

export const MAX_DAG_NODES = 16;
export const DEFAULT_MAX_DAG_NODES = 16;
export const MAX_DAG_CONCURRENCY = 5;
export const DEFAULT_MAX_DAG_CONCURRENCY = 3;
export const RECOMMENDED_MAX_DAG_DEPTH = 3;
// P1-01: Must start with alphanumeric, no '..', cannot end with '.'
const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/;

function resolveRealishPath(p, cwd) {
  const abs = path.resolve(cwd || process.cwd(), String(p || ''));
  let normalized = abs;
  try {
    if (fs.existsSync(abs)) {
      normalized = fs.realpathSync(abs);
    } else {
      // Resolve existing ancestor directory to catch symlinks/junctions
      let cur = path.dirname(abs);
      const tail = [path.basename(abs)];
      while (cur && cur !== path.dirname(cur)) {
        if (fs.existsSync(cur)) {
          normalized = path.join(fs.realpathSync(cur), ...tail.reverse());
          break;
        }
        tail.push(path.basename(cur));
        cur = path.dirname(cur);
      }
    }
  } catch {
    normalized = abs;
  }
  const clean = path.normalize(normalized).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function pathsOverlap(pA, pB) {
  if (pA === pB) return true;
  const sep = path.sep;
  return pA.startsWith(`${pB}${sep}`) || pB.startsWith(`${pA}${sep}`);
}

export function hasWriteScopeConflict(nodeA, nodeB, defaultCwd) {
  if (nodeA.mode !== 'rw' || nodeB.mode !== 'rw') return false;
  const scopeA = Array.isArray(nodeA.scope) ? nodeA.scope.filter(Boolean) : [];
  const scopeB = Array.isArray(nodeB.scope) ? nodeB.scope.filter(Boolean) : [];
  // Unscoped rw tasks can touch arbitrary files -> serialize defensively.
  if (scopeA.length === 0 || scopeB.length === 0) return true;
  const resolvedA = scopeA.map((p) => resolveRealishPath(p, nodeA.cwd || defaultCwd));
  const resolvedB = scopeB.map((p) => resolveRealishPath(p, nodeB.cwd || defaultCwd));
  // P1-02: Bidirectional directory/file containment check (e.g. src vs src/x)
  for (const a of resolvedA) {
    for (const b of resolvedB) {
      if (pathsOverlap(a, b)) return true;
    }
  }
  return false;
}

function neutralizeAtFileRefs(text) {
  // P0-02: Prevent untrusted upstream text from ever triggering downstream @file: expansion
  return String(text || '').replace(/@file:/gi, '@\u200Bfile:');
}

export function validateDagSpec(spec, { allowInternalPrivileges = false } = {}) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new Error('DAG 任务规范必须是对象，且包含 tasks 数组');
  }
  const rawTasks = spec.tasks;
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    throw new Error('tasks 必须是非空数组');
  }
  let maxNodes = DEFAULT_MAX_DAG_NODES;
  if (spec.maxNodes !== undefined) {
    const mn = Number(spec.maxNodes);
    if (!Number.isFinite(mn) || mn < 1 || mn > MAX_DAG_NODES) {
      throw new Error(`maxNodes 无效（需 1-${MAX_DAG_NODES} 整数）: ${spec.maxNodes}`);
    }
    maxNodes = Math.floor(mn);
  }
  if (rawTasks.length > maxNodes) {
    throw new Error(`单次 DAG 最多支持 ${maxNodes} 个节点（硬上限 ${MAX_DAG_NODES}），当前为 ${rawTasks.length} 个`);
  }

  // Decoupled concurrency cap strictly in [1, 5] (default 3) to avoid rate-limit storms & Windows process overload
  let maxConcurrency = DEFAULT_MAX_DAG_CONCURRENCY;
  if (spec.maxConcurrency !== undefined) {
    const n = Number(spec.maxConcurrency);
    if (!Number.isFinite(n) || n < 1) {
      throw new Error(`maxConcurrency 无效（需 1-${MAX_DAG_CONCURRENCY} 整数）: ${spec.maxConcurrency}`);
    }
    maxConcurrency = Math.min(MAX_DAG_CONCURRENCY, Math.max(1, Math.floor(n)));
  }

  const maxUpstreamChars =
    spec.maxUpstreamChars !== undefined
      ? Math.min(16000, Math.max(100, Math.floor(Number(spec.maxUpstreamChars) || 3000)))
      : 3000;
  const maxTotalUpstreamChars =
    spec.maxTotalUpstreamChars !== undefined
      ? Math.min(40000, Math.max(100, Math.floor(Number(spec.maxTotalUpstreamChars) || 12000)))
      : 12000;

  const nodes = [];
  const byId = new Map();
  const seenLower = new Map();

  for (let i = 0; i < rawTasks.length; i++) {
    const raw = rawTasks[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`tasks[${i}] 必须是对象`);
    }
    const id = String(raw.id || '').trim();
    if (!id || !NODE_ID_RE.test(id) || id.includes('..') || id.endsWith('.')) {
      throw new Error(`tasks[${i}].id 无效（须以字母/数字开头，不含 ".."，不以 "." 结尾，1-48 字符）: "${id}"`);
    }
    const lowerId = id.toLowerCase();
    if (byId.has(id) || seenLower.has(lowerId)) {
      throw new Error(`存在重复或大小写冲突的节点 ID: "${id}" (与 "${seenLower.get(lowerId)}" 冲突)`);
    }
    if (typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
      throw new Error(`节点 "${id}" 缺少非空字符串 prompt`);
    }
    const prompt = raw.prompt.trim();

    // P2-02: Reject invalid dependsOn types instead of silently dropping them
    let dependsOn = [];
    if (raw.dependsOn !== undefined) {
      if (!Array.isArray(raw.dependsOn)) {
        throw new Error(`节点 "${id}" 的 dependsOn 必须是字符串数组`);
      }
      const depSet = new Set();
      for (const d of raw.dependsOn) {
        if (typeof d !== 'string' || !d.trim()) {
          throw new Error(`节点 "${id}" 的 dependsOn 包含无效依赖项`);
        }
        depSet.add(d.trim());
      }
      dependsOn = [...depSet];
    }
    if (dependsOn.includes(id)) {
      throw new Error(`节点 "${id}" 不能依赖自身`);
    }
    if (raw.onDepFail !== undefined && !['skip', 'continue', 'fail'].includes(raw.onDepFail)) {
      throw new Error(`节点 "${id}" 的 onDepFail 无效（仅支持 skip / continue / fail）: ${raw.onDepFail}`);
    }
    const onDepFail = raw.onDepFail || 'skip';

    if (raw.scope !== undefined && !Array.isArray(raw.scope)) {
      throw new Error(`节点 "${id}" 的 scope 必须是字符串数组`);
    }
    if (raw.refs !== undefined && !Array.isArray(raw.refs)) {
      throw new Error(`节点 "${id}" 的 refs 必须是字符串数组`);
    }

    // P0-01: Strict boolean checks (=== true) & block privileged flags unless explicitly trusted
    const node = {
      id,
      prompt,
      dependsOn,
      onDepFail,
      goal: typeof raw.goal === 'string' ? raw.goal : '',
      taskType: typeof raw.taskType === 'string' && raw.taskType.trim() ? raw.taskType.trim() : null,
      model: typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null,
      mode: raw.mode === 'rw' ? 'rw' : 'ro',
      scope: Array.isArray(raw.scope) ? raw.scope.map(String) : [],
      refs: Array.isArray(raw.refs) ? raw.refs.map(String) : [],
      format: typeof raw.format === 'string' ? raw.format : '',
      label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id,
      cwd: typeof raw.cwd === 'string' && raw.cwd.trim() ? raw.cwd.trim() : null,
      force: raw.force === true,
      isHardProblem: raw.isHardProblem === true,
      allowPolicyOverride: allowInternalPrivileges === true && raw.allowPolicyOverride === true,
      allowSensitiveRefs: allowInternalPrivileges === true && raw.allowSensitiveRefs === true,
    };
    nodes.push(node);
    byId.set(id, node);
    seenLower.set(lowerId, id);
  }

  for (const node of nodes) {
    for (const depId of node.dependsOn) {
      if (!byId.has(depId)) {
        throw new Error(`节点 "${node.id}" 引用了不存在的上游依赖 "${depId}"`);
      }
    }
  }

  // Kahn topological sort to detect cycles and compute wave depth.
  const inDegree = new Map();
  const dependents = new Map();
  for (const node of nodes) {
    inDegree.set(node.id, node.dependsOn.length);
    dependents.set(node.id, []);
  }
  for (const node of nodes) {
    for (const depId of node.dependsOn) {
      dependents.get(depId).push(node.id);
    }
  }

  const queue = [];
  const depth = new Map();
  for (const node of nodes) {
    if (inDegree.get(node.id) === 0) {
      queue.push(node.id);
      depth.set(node.id, 0);
    }
  }

  const topoOrder = [];
  while (queue.length > 0) {
    const id = queue.shift();
    topoOrder.push(id);
    const curDepth = depth.get(id) ?? 0;
    for (const nextId of dependents.get(id)) {
      depth.set(nextId, Math.max(depth.get(nextId) ?? 0, curDepth + 1));
      const nextDeg = inDegree.get(nextId) - 1;
      inDegree.set(nextId, nextDeg);
      if (nextDeg === 0) queue.push(nextId);
    }
  }

  if (topoOrder.length !== nodes.length) {
    const cycleNodes = nodes.filter((n) => (inDegree.get(n.id) || 0) > 0).map((n) => n.id);
    throw new Error(`检测到 DAG 环依赖，涉及节点: ${cycleNodes.join(', ')}`);
  }

  const maxDepth = Math.max(0, ...depth.values());
  const depthWarning = maxDepth >= RECOMMENDED_MAX_DAG_DEPTH
    ? `当前 DAG 拓扑深度为 ${maxDepth + 1} 层（建议 ≤ ${RECOMMENDED_MAX_DAG_DEPTH} 层，做宽不做深，长链路建议分阶段收单确认）`
    : null;

  return {
    nodes,
    byId,
    dependents,
    topoOrder,
    depth,
    maxDepth,
    depthWarning,
    maxNodes,
    maxConcurrency,
    maxUpstreamChars,
    maxTotalUpstreamChars,
    failFast: spec.failFast === true,
    respectRoiGate: spec.respectRoiGate === true,
    label: deriveTaskLabel(
      typeof spec.label === 'string' && spec.label.trim() ? spec.label.trim() : nodes.map((n) => n.id).join(' -> '),
      typeof spec.label === 'string' && spec.label.trim()
        ? spec.label.trim()
        : `DAG(${nodes.length}) ${nodes[0].label || nodes[0].id}`,
    ),
    cwd: typeof spec.cwd === 'string' && spec.cwd.trim() ? spec.cwd.trim() : process.cwd(),
  };
}

function fitWithinBudget(text, budget, fallbackNotice = '[上游预算已满，已截断]') {
  const s = String(text || '');
  if (budget <= 0) return { fitted: '', sourceChars: 0 };
  if (s.length <= budget) return { fitted: s, sourceChars: s.length };
  const suffix = `\n... ${fallbackNotice}`;
  if (budget <= suffix.length + 12) {
    return { fitted: s.slice(0, budget), sourceChars: budget };
  }
  const sourceChars = budget - suffix.length;
  return { fitted: s.slice(0, sourceChars) + suffix, sourceChars };
}

function buildUpstreamParts(depId, depResult) {
  const status = depResult?.status || 'UNKNOWN';
  const hitRoute = depResult?.hitRoute || depResult?.ticket?.route || 'N/A';
  // P1-05: Prefer redactedContent when propagating downstream to prevent secret re-exposure
  const rawSafeAnswer = String(depResult?.redactedContent ?? depResult?.content ?? '').trim();
  const ticketMd = neutralizeAtFileRefs(String(depResult?.ticketMarkdown || '').trim());
  const safeReason = depResult?.reason ? neutralizeAtFileRefs(String(depResult.reason)) : '';
  const answerText = neutralizeAtFileRefs(rawSafeAnswer);
  const notice = `[已截断，完整见 ${depResult?.answerPath || '节点目录'}]`;
  return {
    status,
    hitRoute,
    notice,
    ticket: ticketMd || `[${depId}] ${status} (${hitRoute})`,
    answer: answerText || (safeReason ? `(${safeReason})` : '(无正文输出)'),
    header: `### 上游节点 [${depId}] (${status} · ${hitRoute})`,
  };
}

/**
 * P0-02 + P1-03 + P1-04:
 * - Single-pass placeholder substitution with per-dep AND global budget caps (duplicate refs share budget).
 * - All headers and separators are strictly accounted inside `maxTotalUpstreamChars` (total injected <= budget).
 * - Exposes `applyTemplateToExpanded(expandedText)` so `nagi-dispatch.mjs` runs `@file:` expansion on user's
 *   raw prompt FIRST and substitutes upstream placeholders AFTER expansion (complete physical isolation).
 */
export function buildNodePromptWithDeps(
  node,
  depResultsMap,
  { maxUpstreamChars = 3000, maxTotalUpstreamChars = 12000, onInject } = {},
) {
  if (!node.dependsOn || node.dependsOn.length === 0) {
    return {
      prompt: node.prompt,
      rawUserPrompt: node.prompt,
      injectedUpstreamContext: '',
      applyTemplateToExpanded: null,
      injectedDeps: [],
      totalInjectedChars: 0,
    };
  }

  const allowedDeps = new Set(node.dependsOn);
  const partsById = new Map();
  const depRemaining = new Map();
  for (const depId of node.dependsOn) {
    partsById.set(depId, buildUpstreamParts(depId, depResultsMap.get(depId)));
    depRemaining.set(depId, Math.max(0, Math.floor(maxUpstreamChars)));
  }

  const totalBudget = Math.max(0, Math.floor(maxTotalUpstreamChars));
  let remainingTotal = totalBudget;
  const referencedDeps = new Set();
  const placeholderRe = /\{\{\s*deps\.([A-Za-z0-9][A-Za-z0-9_.-]{0,47}?)(?:\.(ticket|answer))?\s*\}\}/g;

  // Pre-compute deterministic substitution plan on original template (single-pass, per-dep + global budget)
  const resolvedSlots = [];
  const replacedPrompt = node.prompt.replace(placeholderRe, (match, depId, field) => {
    if (!allowedDeps.has(depId)) return match;
    referencedDeps.add(depId);
    const parts = partsById.get(depId);
    const depLeft = depRemaining.get(depId) ?? 0;
    const budget = Math.min(depLeft, remainingTotal);
    if (budget <= 0) {
      resolvedSlots.push('');
      return '';
    }
    let rawChunk;
    if (field === 'ticket') {
      rawChunk = parts.ticket;
    } else if (field === 'answer') {
      rawChunk = parts.answer;
    } else {
      rawChunk = `${parts.header}\n${parts.ticket}\n\n**提纯产出**:\n${parts.answer}`;
    }
    const { fitted, sourceChars } = fitWithinBudget(rawChunk, budget, parts.notice);
    depRemaining.set(depId, Math.max(0, depLeft - fitted.length));
    remainingTotal = Math.max(0, remainingTotal - fitted.length);
    onInject?.(depId, field || 'template', fitted, fitted !== rawChunk, rawChunk, sourceChars);
    resolvedSlots.push(fitted);
    return fitted;
  });

  // Auto-inject unreferenced dependencies accounting for banner + separator overhead strictly inside remainingTotal
  const banner = '## 上游依赖节点交付物（Nagi DAG 自动注入，纯文本只读）\n\n';
  const separator = '\n\n---\n\n';
  const unrefIds = node.dependsOn.filter((d) => !referencedDeps.has(d));
  const autoSections = [];
  if (unrefIds.length > 0 && remainingTotal > banner.length) {
    remainingTotal -= banner.length;
    for (const depId of unrefIds) {
      const sepCost = autoSections.length > 0 ? separator.length : 0;
      const depLeft = depRemaining.get(depId) ?? 0;
      const budget = Math.min(depLeft, remainingTotal - sepCost);
      if (budget <= 0) break;
      const parts = partsById.get(depId);
      const fullSection = `${parts.header}\n${parts.ticket}\n\n**提纯产出**:\n${parts.answer}`;
      const { fitted, sourceChars } = fitWithinBudget(fullSection, budget, parts.notice);
      if (fitted) {
        onInject?.(depId, 'auto', fitted, fitted !== fullSection, fullSection, sourceChars);
        autoSections.push(fitted);
        depRemaining.set(depId, Math.max(0, depLeft - fitted.length));
        remainingTotal = Math.max(0, remainingTotal - sepCost - fitted.length);
      }
    }
  }

  const injectedUpstreamContext =
    autoSections.length > 0 ? `${banner}${autoSections.join(separator)}` : '';

  // Post-expand transformer: applies the pre-computed pure-text substitutions AFTER @file: expansion
  const applyTemplateToExpanded =
    resolvedSlots.length > 0
      ? (expandedText) => {
          let idx = 0;
          return String(expandedText).replace(placeholderRe, (match, depId) => {
            if (!allowedDeps.has(depId)) return match;
            return resolvedSlots[idx++] ?? '';
          });
        }
      : null;

  return {
    prompt: replacedPrompt,
    rawUserPrompt: node.prompt,
    injectedUpstreamContext,
    applyTemplateToExpanded,
    injectedDeps: [...node.dependsOn],
    totalInjectedChars: totalBudget - remainingTotal,
  };
}

function summarizeBatchStats(nodeResults) {
  const counts = { total: nodeResults.length, ok: 0, partial: 0, failed: 0, skipped: 0 };
  let savedAgTokens = 0;
  let netSavedAgTokens = 0;
  let savedAgTurns = 0;
  let wastedTokens = 0;
  let wastedCredits = 0;
  let wastedQuotaPct = 0;
  let agOrchestrationLossTokens = 0;
  let subagentCredits = 0;
  let subagentQuotaDeltaPct = 0;
  const touchedFiles = new Set();

  for (const r of nodeResults) {
    if (r.status === 'OK') counts.ok += 1;
    else if (r.status === 'PARTIAL') counts.partial += 1;
    else if (r.status === 'SKIPPED') counts.skipped += 1;
    else counts.failed += 1;

    const s = r.savings || {};
    savedAgTokens += Number(s.savedAgTokens || 0);
    netSavedAgTokens += Number(s.netSavedAgTokens ?? s.savedAgTokens ?? 0);
    savedAgTurns += Number(s.savedAgTurns || 0);
    wastedTokens += Number(s.wastedTokens || 0);
    wastedCredits += Number(s.wastedCredits || 0);
    wastedQuotaPct += Number(s.wastedQuotaPct || 0);
    agOrchestrationLossTokens += Number(s.agOrchestrationLossTokens || 0);
    // P1-09: Align with real ticket-engine savings field (`subagentCredits`)
    subagentCredits += Number(s.subagentCredits ?? s.estimatedCredits ?? 0);
    subagentQuotaDeltaPct += Number(s.subagentQuotaDeltaPct || 0);
    for (const f of r.touchedFiles || []) touchedFiles.add(f);
  }

  return {
    counts,
    savedAgTokens,
    netSavedAgTokens,
    savedAgTurns: savedAgTurns || (netSavedAgTokens > 0 ? Math.max(1, Math.round(netSavedAgTokens / 12000)) : 0),
    wastedTokens,
    wastedCredits: Number(wastedCredits.toFixed(4)),
    wastedQuotaPct: Number(wastedQuotaPct.toFixed(2)),
    agOrchestrationLossTokens,
    subagentCredits: Number(subagentCredits.toFixed(4)),
    subagentQuotaDeltaPct: Number(subagentQuotaDeltaPct.toFixed(2)),
    estimatedCredits: Number(subagentCredits.toFixed(4)),
    touchedFiles: [...touchedFiles],
  };
}

export function formatBatchTicket({ batchId, label, status, durationMs, batchDir, nodeResults, stats }) {
  const durSec = (durationMs / 1000).toFixed(1);
  const subParts = [];
  if (stats.subagentQuotaDeltaPct > 0) subParts.push(`Codex 5h -${stats.subagentQuotaDeltaPct}%`);
  if (stats.subagentCredits > 0) subParts.push(`CB ${stats.subagentCredits} 积分`);
  const wasteParts = [];
  if (stats.wastedQuotaPct > 0) wasteParts.push(`Codex 5h -${stats.wastedQuotaPct}%`);
  if (stats.wastedCredits > 0) wasteParts.push(`CB ${stats.wastedCredits} 积分`);
  if (stats.wastedTokens > 0 && wasteParts.length === 0) wasteParts.push(`${stats.wastedTokens} tok`);
  if (stats.agOrchestrationLossTokens > 0) wasteParts.push(`AG编排 ${stats.agOrchestrationLossTokens} tok`);
  const lines = [
    `### Nagi DAG Batch Ticket v1 · ${status}`,
    `- **批次**: \`${batchId}\` · ${label} · 耗时 ${durSec}s`,
    `- **节点汇总**: 总计 ${stats.counts.total} | 成功 ${stats.counts.ok} | 部分 ${stats.counts.partial} | 失败 ${stats.counts.failed} | 跳过 ${stats.counts.skipped}`,
    `- **等效节省**: 净省 AG ${stats.netSavedAgTokens} tok (~${stats.savedAgTurns} 轮)${subParts.length ? ` · 子代理消耗 ${subParts.join(' + ')}` : ''}${wasteParts.length ? ` · 失败损耗 ${wasteParts.join(' / ')}` : ''}`,
    `- **批次目录**: \`${batchDir}\``,
    '',
    '| 节点 | 层级 | 依赖 | 状态 | 命中路线 | 耗时 | 摘要 / 产出 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const r of nodeResults) {
    const deps = r.dependsOn?.length ? r.dependsOn.join(', ') : '-';
    const route = r.hitRoute || '-';
    const sec = r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : '-';
    const rawSummary = (r.summary || r.reason || '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
    const summary = rawSummary.length > 90 ? `${rawSummary.slice(0, 90)}…` : rawSummary || '-';
    const runRef = r.runId ? ` (\`${r.runId}\`)` : '';
    lines.push(`| \`${r.id}\` | L${r.depth} | ${deps} | **${r.status}** | ${route} | ${sec} | ${summary}${runRef} |`);
  }

  if (stats.touchedFiles.length > 0) {
    lines.push('', `- **改动文件**: ${stats.touchedFiles.map((f) => `\`${f}\``).join(', ')}`);
  }

  return lines.join('\n');
}

export async function previewDagPlan(
  spec,
  {
    configPath = DEFAULT_CONFIG_PATH,
    healthPath = DEFAULT_HEALTH_PATH,
    ledgerPath = DEFAULT_USAGE_LEDGER_PATH,
    runtimeDir = DEFAULT_RUNTIME_DIR,
    allowInternalPrivileges = false,
  } = {},
) {
  const plan = validateDagSpec(spec, { allowInternalPrivileges });
  const config = loadConfig(configPath);
  const health = loadHealth(healthPath);
  const ledger = loadUsageLedger(ledgerPath);
  const quotas = await collectAllQuotas({ healthPath, ledgerPath, activeProbe: false });
  const quotaState = evaluateQuotaPolicy(config, { ledger, quotas });
  const routingPolicy = { ...createDefaultRoutingPolicy(), ...(config.routingPolicy || {}) };

  const modelMetaById = new Map((config.models || []).map((m) => [m.id, m]));
  const previewNodes = plan.topoOrder.map((id) => {
    const node = plan.byId.get(id);
    let matchedTask = node.taskType ? (config.tasks || []).find((t) => t.id === node.taskType) || null : null;
    if (!matchedTask && routingPolicy.enableRouteHints) {
      const hint = matchTaskRouteHint({ prompt: node.prompt, files: [...node.scope, ...node.refs] }, config);
      if (hint?.taskId) matchedTask = (config.tasks || []).find((t) => t.id === hint.taskId) || null;
    }
    const resolvedTask = matchedTask || (config.tasks || []).find((t) => t.id === 'standard-code') || (config.tasks || [])[0] || null;
    const { effectiveMode: budgetMode } = resolveTaskBudgetMode(config, resolvedTask, { quotaState });
    const requested = [...new Set([node.model, ...(resolvedTask?.chain || [])].filter(Boolean))];

    const skippedByPolicy = [];
    let activeChain = requested.filter((routeId) => {
      const check = isModelActive(config, routeId, { budgetMode, allowUnknown: false });
      if (check.active) return true;
      skippedByPolicy.push(`${routeId}(${check.reason})`);
      return false;
    });
    if (node.model && !activeChain.includes(node.model)) activeChain = [];
    if (node.mode === 'rw') {
      activeChain = activeChain.filter((r) => r.startsWith('codex/') || r.startsWith('codebuddy/'));
    }
    if (!node.model && config.masterChannel && config.masterChannel !== 'antigravity') {
      const nonSame = activeChain.filter((r) => !isSameOriginAsMaster(config.masterChannel, r, modelMetaById.get(r)));
      const same = activeChain.filter((r) => isSameOriginAsMaster(config.masterChannel, r, modelMetaById.get(r)));
      activeChain = [...nonSame, ...same];
    }

    const ordered = orderRoutesByHealth(activeChain, health);
    const coolingSkipped = (ordered.skipped || []).map((x) => (typeof x === 'string' ? x : x.route));
    activeChain = ordered.active;

    let stickySkipped = [];
    if (routingPolicy.enableStickyAvoidance && activeChain.length > 0) {
      const stickyRes = filterRoutesByStickyAvoidance(activeChain, {
        taskScope: resolvedTask?.id || null,
        policy: routingPolicy,
        filePath: path.join(runtimeDir, 'session-avoidance.json'),
      });
      activeChain = stickyRes.active;
      stickySkipped = stickyRes.avoided.map((a) => a.route);
    }

    const effectiveRoute = activeChain[0] || null;
    const meta = effectiveRoute ? modelMetaById.get(effectiveRoute) : null;
    return {
      id: node.id,
      label: node.label,
      depth: plan.depth.get(node.id) ?? 0,
      dependsOn: node.dependsOn,
      mode: node.mode,
      scope: node.scope,
      matchedTaskId: resolvedTask?.id || null,
      budgetMode,
      effectiveRoute,
      fallbackChain: activeChain.slice(1, 4),
      costTag: meta?.costTag || (effectiveRoute?.startsWith('codex/') ? 'Codex 订阅' : effectiveRoute ? '未知' : '无可用路线'),
      skippedRoutes: [...skippedByPolicy, ...coolingSkipped.map((r) => `${r}(冷却)`), ...stickySkipped.map((r) => `${r}(避坑)`)],
    };
  });

  // Detect potential rw write-scope conflicts between nodes that could otherwise run in parallel
  const writeConflicts = [];
  const rwNodes = [...plan.byId.values()].filter((t) => t.mode === 'rw');
  const isAncestor = (a, b) => {
    const visited = new Set();
    const stack = [...(plan.byId.get(b)?.dependsOn || [])];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === a) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const p of plan.byId.get(cur)?.dependsOn || []) stack.push(p);
    }
    return false;
  };
  for (let i = 0; i < rwNodes.length; i++) {
    for (let j = i + 1; j < rwNodes.length; j++) {
      const a = rwNodes[i];
      const b = rwNodes[j];
      if (isAncestor(a.id, b.id) || isAncestor(b.id, a.id)) continue;
      if (hasWriteScopeConflict(a, b)) {
        writeConflicts.push({ a: a.id, b: b.id, reason: '写范围重叠，执行时将自动串行化' });
      }
    }
  }

  const layers = [];
  for (const n of previewNodes) {
    if (!layers[n.depth]) layers[n.depth] = [];
    layers[n.depth].push(n.id);
  }

  const lines = [
    `### Nagi DAG 执行预演（Dry-Run · 未实际扣费）`,
    `- **流水线**: ${plan.label} ｜ 共 ${previewNodes.length}/${plan.maxNodes} 节点 ｜ 最大并发 ${plan.maxConcurrency} ｜ failFast=${plan.failFast ? '开' : '关'}`,
    `- **全局开关**: ${config.enabled ? (config.draining ? '🟡 Drain 优雅停机中' : '🟢 已开启') : '🔴 已关闭（实际派发将被拦截）'} ｜ 预算模式: \`${config.budgetMode}\``,
    `- **拓扑分层**: ${layers.map((ids, d) => `L${d}[${ids.join(', ')}]`).join(' → ')}`,
    ...(plan.depthWarning ? [`- **浅层链路提示**: ⚠️ ${plan.depthWarning}`] : []),
    '',
    '| 节点 | 层级 | 依赖 | 模式 | 预计命中路线 | 计费标签 | 跳过/备选说明 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const n of previewNodes) {
    const deps = n.dependsOn.length ? n.dependsOn.join(', ') : '-';
    const route = n.effectiveRoute || '⚠️ 无可用路线';
    const note = [
      n.fallbackChain.length ? `备选 ${n.fallbackChain.length} 路` : '',
      n.skippedRoutes.length ? `跳过: ${n.skippedRoutes.slice(0, 2).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('；') || '-';
    lines.push(`| \`${n.id}\` | L${n.depth} | ${deps} | ${n.mode} | \`${route}\` | ${n.costTag} | ${note} |`);
  }
  if (writeConflicts.length > 0) {
    lines.push('', `- **写冲突自动串行提示**: ${writeConflicts.map((c) => `\`${c.a}\` ⇄ \`${c.b}\``).join('、')}`);
  }

  const blockedNodes = previewNodes.filter((n) => !n.effectiveRoute).map((n) => n.id);
  return {
    version: 1,
    ok: blockedNodes.length === 0 && config.enabled && !config.draining,
    dryRun: true,
    status: 'DRY_RUN',
    verdict: 'DRY_RUN',
    exitCode: 0,
    label: plan.label,
    maxConcurrency: plan.maxConcurrency,
    topoOrder: plan.topoOrder,
    layers,
    nodes: previewNodes,
    writeConflicts,
    blockedNodes,
    ticketMarkdown: lines.join('\n'),
  };
}

export async function runDagDispatch(
  spec,
  {
    dispatchFn = runUnifiedDispatch,
    configPath = DEFAULT_CONFIG_PATH,
    teamMdPath = DEFAULT_TEAM_MD_PATH,
    healthPath = DEFAULT_HEALTH_PATH,
    ledgerPath = DEFAULT_USAGE_LEDGER_PATH,
    runtimeDir = DEFAULT_RUNTIME_DIR,
    outDir = null,
    dryRun = false,
    skipLiveConfigCheck = false,
    allowInternalPrivileges = false,
  } = {},
) {
  if (dryRun === true || spec?.dryRun === true) {
    return previewDagPlan(spec, { configPath, healthPath, ledgerPath, runtimeDir, allowInternalPrivileges });
  }
  const plan = validateDagSpec(spec, { allowInternalPrivileges });
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const batchId = `dag-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const batchDir = outDir ? path.resolve(outDir) : path.join(runtimeDir, 'runs', batchId);
  fs.mkdirSync(path.join(batchDir, 'nodes'), { recursive: true });

  const resultsById = new Map();
  const blockedBy = new Map();
  const injection = new Map();
  const log = event => appendCollabEvent(batchDir, event);
  const remaining = new Set(plan.topoOrder);
  const runningNodes = new Map(); // id -> { node, childRunId }
  let failFastTriggered = false;
  let cancelPropagated = false;
  let doneCount = 0;

  // P1-09: Persist compact live DAG topology + node statuses so UI renders real dependency edges in real time.
  const buildLiveNodeSnapshot = () =>
    plan.topoOrder.map((id) => {
      const node = plan.byId.get(id);
      const finished = resultsById.get(id);
      const isRunning = runningNodes.has(id);
      const status = finished
        ? finished.status === 'OK'
          ? 'completed'
          : finished.status === 'SKIPPED'
            ? 'skipped'
            : finished.status === 'PARTIAL'
              ? 'partial'
              : 'failed'
        : isRunning
          ? 'running'
          : 'waiting';
      return {
        id,
        label: node.label,
        depth: plan.depth.get(id) ?? 0,
        dependsOn: node.dependsOn,
        status,
        hitRoute: finished?.hitRoute || null,
        startedAt: runningNodes.get(id)?.startedAt || finished?.startedAt || null,
        finishedAt: finished?.finishedAt || null,
        writeBlockedBy: blockedBy.get(id) || null,
        relayCount: finished?.relayChain?.length ? finished.relayChain.length - 1 : 0,
        relayChain: finished?.relayChain || [],
        touchedFiles: finished?.touchedFiles || [],
        contextBreakdown: {
          prompt: Math.round(node.prompt.length / 4),
          inject: injection.get(id) || 0,
          cache: finished?.realUsage?.cachedInputTokens || 0,
          output: finished?.realUsage?.outputTokens || 0,
          contextWindow: finished?.realUsage?.contextWindow ?? 128000,
        },
        updatedAt: new Date().toISOString(),
      };
    });

  const activeRun = createActiveRun(
    {
      runId: batchId,
      channel: 'dag',
      route: `dag/${plan.nodes.length}-nodes`,
      model: `DAG(${plan.nodes.length})`,
      taskLabel: plan.label,
      phase: `DAG 初始化 0/${plan.nodes.length}`,
      outDir: batchDir,
      attemptIndex: 1,
      totalCandidates: plan.nodes.length,
      nodes: buildLiveNodeSnapshot(),
    },
    runtimeDir,
  );

  const updatePhase = () => {
    const runningIds = [...runningNodes.keys()];
    const suffix = runningIds.length ? ` · 运行中: ${runningIds.join(',')}` : '';
    activeRun.update({
      phase: `DAG ${doneCount}/${plan.nodes.length} 完成${suffix}`,
      attemptIndex: Math.min(plan.nodes.length, doneCount + 1),
      nodes: buildLiveNodeSnapshot(),
    });
  };

  // P1-06: Continuously propagate batch cancellation to all in-flight child runs (catches late registrations)
  const propagateBatchCancellation = () => {
    cancelPropagated = true;
    for (const { childRunId } of runningNodes.values()) {
      try {
        killActiveRun(childRunId, runtimeDir);
      } catch {
        // Best-effort cancellation propagation.
      }
    }
  };

  const cancelPollTimer = setInterval(() => {
    if (activeRun.isCancelled()) propagateBatchCancellation();
  }, 300);
  if (typeof cancelPollTimer.unref === 'function') cancelPollTimer.unref();

  const checkLiveDisabledOrDraining = () => {
    if (skipLiveConfigCheck) return null;
    try {
      const liveCfg = loadConfig(configPath);
      if (liveCfg?._configCorrupt) return '配置文件损坏（只读保护），中止后续节点派发';
      if (liveCfg?.draining) return '系统已进入优雅停机（Drain），未启动节点跳过';
      if (liveCfg && liveCfg.enabled === false) return '多 Agent 协作总开关已关闭，未启动节点跳过';
    } catch {
      // Ignore transient read issues.
    }
    return null;
  };

  const finishNode = (id, record) => {
    record.startedAt = runningNodes.get(id)?.startedAt || null;
    record.finishedAt = new Date().toISOString();
    blockedBy.delete(id);
    log({ type: 'finish', nodeId: id, status: record.status, hitRoute: record.hitRoute || null,
      durationMs: record.durationMs, touchedFiles: record.touchedFiles });
    resultsById.set(id, record);
    remaining.delete(id);
    runningNodes.delete(id);
    doneCount += 1;
    // P2-02: Only FAIL or PARTIAL triggers failFast (SKIPPED does not cascade into unrelated branches)
    if (plan.failFast && (record.status === 'FAIL' || record.status === 'PARTIAL')) {
      failFastTriggered = true;
    }
    updatePhase();
  };

  try {
    await new Promise((resolveAll) => {
      const pump = () => {
        if (activeRun.isCancelled()) propagateBatchCancellation();

        // First settle nodes whose dependencies are all finished and should skip/fail immediately.
        let settledAny = true;
        while (settledAny) {
          settledAny = false;
          for (const id of [...remaining]) {
            if (runningNodes.has(id)) continue;
            const node = plan.byId.get(id);
            const allDepsDone = node.dependsOn.every((depId) => resultsById.has(depId));
            if (!allDepsDone) continue;

            // P2-02: Evaluate explicit dependency failure policy before generic failFast skip
            const failedDeps = node.dependsOn.filter((depId) => resultsById.get(depId)?.status !== 'OK');
            if (failedDeps.length > 0 && node.onDepFail === 'fail') {
              const reason = `上游依赖未完成 (${failedDeps.map((d) => `${d}:${resultsById.get(d)?.status}`).join(', ')})`;
              finishNode(id, {
                id,
                label: node.label,
                depth: plan.depth.get(id) ?? 0,
                dependsOn: node.dependsOn,
                status: 'FAIL',
                ok: false,
                verdict: 'FAILED',
                reason,
                durationMs: 0,
                content: '',
                redactedContent: '',
                touchedFiles: [],
              });
              settledAny = true;
              continue;
            }

            if (cancelPropagated || activeRun.isCancelled()) {
              finishNode(id, {
                id,
                label: node.label,
                depth: plan.depth.get(id) ?? 0,
                dependsOn: node.dependsOn,
                status: 'SKIPPED',
                ok: false,
                verdict: 'SKIPPED',
                reason: 'DAG 批次已被用户终止，未启动节点跳过',
                durationMs: 0,
                content: '',
                redactedContent: '',
                touchedFiles: [],
              });
              settledAny = true;
              continue;
            }

            if (failFastTriggered && !(failedDeps.length > 0 && node.onDepFail === 'continue')) {
              finishNode(id, {
                id,
                label: node.label,
                depth: plan.depth.get(id) ?? 0,
                dependsOn: node.dependsOn,
                status: 'SKIPPED',
                ok: false,
                verdict: 'SKIPPED',
                reason: 'failFast 已触发，未启动节点跳过',
                durationMs: 0,
                content: '',
                redactedContent: '',
                touchedFiles: [],
              });
              settledAny = true;
              continue;
            }

            if (failedDeps.length > 0 && node.onDepFail !== 'continue') {
              const reason = `上游依赖未完成 (${failedDeps.map((d) => `${d}:${resultsById.get(d)?.status}`).join(', ')})`;
              finishNode(id, {
                id,
                label: node.label,
                depth: plan.depth.get(id) ?? 0,
                dependsOn: node.dependsOn,
                status: 'SKIPPED',
                ok: false,
                verdict: 'SKIPPED',
                reason,
                durationMs: 0,
                content: '',
                redactedContent: '',
                touchedFiles: [],
              });
              settledAny = true;
              continue;
            }
          }
        }

        // Check completion.
        if (remaining.size === 0 && runningNodes.size === 0) {
          resolveAll();
          return;
        }

        // Launch ready nodes up to maxConcurrency.
        for (const id of [...remaining]) {
          if (runningNodes.size >= plan.maxConcurrency) break;
          if (runningNodes.has(id)) continue;
          const node = plan.byId.get(id);
          const allDepsDone = node.dependsOn.every((depId) => resultsById.has(depId));
          if (!allDepsDone) continue;

          // Respect live Drain / master switch / batch cancel before launching a new node.
          const stopReason = activeRun.isCancelled()
            ? 'DAG 批次已被用户终止，未启动节点跳过'
            : checkLiveDisabledOrDraining();
          if (stopReason) {
            finishNode(id, {
              id,
              label: node.label,
              depth: plan.depth.get(id) ?? 0,
              dependsOn: node.dependsOn,
              status: 'SKIPPED',
              ok: false,
              verdict: 'SKIPPED',
              reason: stopReason,
              durationMs: 0,
              content: '',
              redactedContent: '',
              touchedFiles: [],
            });
            continue;
          }

          // P1-02: Serialize conflicting rw nodes defensively (including nested dir containment).
          let writeConflict = false;
          for (const { node: activeNode } of runningNodes.values()) {
            if (hasWriteScopeConflict(node, activeNode, plan.cwd)) {
              if (blockedBy.get(id) !== activeNode.id) {
                blockedBy.set(id, activeNode.id);
                const conflictPaths = node.scope.length && activeNode.scope.length
                  ? node.scope.filter(p => hasWriteScopeConflict({ ...node, scope: [p] }, activeNode, plan.cwd))
                  : ['*'];
                log({ type: 'write_wait', nodeId: id, blockedBy: activeNode.id, conflictPaths });
                updatePhase();
              }
              writeConflict = true;
              break;
            }
          }
          if (writeConflict) continue;

          const childRunId = `${batchId}-${id}`;
          blockedBy.delete(id);
          runningNodes.set(id, { node, childRunId, startedAt: new Date().toISOString() });

          const {
            prompt: mergedPrompt,
            rawUserPrompt,
            injectedUpstreamContext,
            applyTemplateToExpanded,
            injectedDeps, totalInjectedChars,
          } = buildNodePromptWithDeps(node, resultsById, {
            maxUpstreamChars: plan.maxUpstreamChars,
            maxTotalUpstreamChars: plan.maxTotalUpstreamChars,
            onInject(from, injectMode, text, truncated, fullText, sourceChars) {
              let preview = '';
              try {
                const safe = redactText(fullText, { redactPii: true }).text;
                let limit = Math.min(sourceChars, 300);
                // A shorter replacement can pull non-injected text into the preview.
                if (truncated && safe !== fullText) {
                  const prefix = redactText(fullText.slice(0, sourceChars), { redactPii: true }).text;
                  let shared = 0;
                  while (shared < limit && shared < prefix.length && safe[shared] === prefix[shared]) shared++;
                  limit = shared;
                }
                preview = safe.slice(0, limit);
              } catch { /* Keep the event without exposing the original text. */ }
              log({ type: 'handoff', from, to: id, injectMode, chars: text.length, truncated, preview });
            },
          });
          const sliceTokEst = Math.round(totalInjectedChars / 4);
          injection.set(id, sliceTokEst);
          log({ type: 'dispatch', nodeId: id, mode: node.mode, scope: node.scope, dependsOn: node.dependsOn,
            promptTokEst: Math.round(node.prompt.length / 4), sliceTokEst });
          updatePhase();
          // Use real postExpandTransform isolation when running against runUnifiedDispatch;
          // custom test dispatchFn receives pre-substituted mergedPrompt directly.
          const isRealUnified = dispatchFn === runUnifiedDispatch;

          const nodeOutDir = path.join(batchDir, 'nodes', id);
          const nodeStartedMs = Date.now();

          // P1-10: Respect respectRoiGate strictly (do not bypass via force or isParallelBatch)
          const effectiveForce = plan.respectRoiGate ? node.force : node.force || plan.nodes.length > 1;
          const effectiveParallelFlag = plan.respectRoiGate ? false : plan.nodes.length > 1;

          Promise.resolve()
            .then(() =>
              dispatchFn({
                runId: childRunId,
                parentCancelPath: activeRun.cancelPath,
                prompt: isRealUnified ? rawUserPrompt : mergedPrompt,
                injectedUpstreamContext,
                postExpandTransform: isRealUnified ? applyTemplateToExpanded : null,
                goal: node.goal,
                taskType: node.taskType,
                model: node.model,
                mode: node.mode,
                scope: node.scope,
                refs: node.refs,
                format: node.format,
                label: `[${id}] ${node.label}`,
                cwd: node.cwd || plan.cwd,
                outDir: nodeOutDir,
                force: effectiveForce,
                isHardProblem: node.isHardProblem,
                isParallelBatch: effectiveParallelFlag,
                allowPolicyOverride: node.allowPolicyOverride,
                allowSensitiveRefs: node.allowSensitiveRefs,
                configPath,
                teamMdPath,
                healthPath,
                ledgerPath,
                runtimeDir,
              }),
            )
            .then((res) => {
              const durationMs = Date.now() - nodeStartedMs;
              // P1-10: Prioritize verdict === 'SELF_HANDLE' BEFORE checking res.ok
              const status =
                res?.verdict === 'SELF_HANDLE'
                  ? 'SKIPPED'
                  : res?.ok
                    ? 'OK'
                    : res?.verdict === 'PARTIAL'
                      ? 'PARTIAL'
                      : 'FAIL';
              const hitRoute =
                res?.ticket?.route ||
                res?.attempts?.slice(-1)?.[0]?.route ||
                node.model ||
                'auto';
              const attempts = res?.attempts || [];
              for (const [i, next] of attempts.slice(1).entries()) {
                log({ type: 'relay', nodeId: id, fromRoute: attempts[i].route, toRoute: next.route,
                  errorCategory: attempts[i].errorCategory || null });
              }
              const last = attempts.at(-1);
              const usage = res?.realUsage || last?.realUsage || last;
              const content = String(res?.content || '');
              const redactedContent = String(res?.redactedContent ?? content);
              // P1-09: Align with ticket-engine.mjs `ticket.outputs.touchedFiles`
              const touchedFiles = [
                ...new Set(
                  res?.ticket?.outputs?.touchedFiles ||
                    res?.ticket?.touchedFiles ||
                    res?.touchedFiles ||
                    [],
                ),
              ];
              const summaryLine =
                res?.ticket?.summary ||
                content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join(' ') ||
                res?.reason ||
                '';
              finishNode(id, {
                id,
                label: node.label,
                depth: plan.depth.get(id) ?? 0,
                dependsOn: node.dependsOn,
                injectedDeps,
                status,
                ok: status === 'OK',
                verdict: res?.verdict || (status === 'OK' ? 'COMPLETED' : status === 'SKIPPED' ? 'SELF_HANDLE' : 'FAILED'),
                exitCode: res?.exitCode ?? (status === 'OK' ? 0 : 1),
                runId: res?.runId || childRunId,
                outDir: res?.outDir || nodeOutDir,
                answerPath: res?.answerPath || null,
                hitRoute,
                relayChain: attempts.map(a => a.route),
                realUsage: usage && {
                  cachedInputTokens: usage.cachedInputTokens, outputTokens: usage.outputTokens,
                  contextWindow: usage.contextWindow,
                },
                matchedTaskId: res?.matchedTaskId || node.taskType || null,
                durationMs,
                content,
                redactedContent,
                summary: summaryLine,
                reason: status === 'OK' ? null : (res?.reason || res?.ticket?.risks || res?.verdict || '执行失败'),
                savings: res?.savings || null,
                touchedFiles,
                ticket: res?.ticket || null,
                ticketMarkdown: res?.ticketMarkdown || '',
              });
            })
            .catch((err) => {
              finishNode(id, {
                id,
                label: node.label,
                depth: plan.depth.get(id) ?? 0,
                dependsOn: node.dependsOn,
                injectedDeps,
                status: 'FAIL',
                ok: false,
                verdict: 'FAILED',
                exitCode: 1,
                runId: childRunId,
                outDir: nodeOutDir,
                answerPath: null,
                hitRoute: node.model || 'unknown',
                durationMs: Date.now() - nodeStartedMs,
                content: '',
                redactedContent: '',
                summary: '',
                reason: err?.message || String(err),
                savings: null,
                touchedFiles: [],
                ticket: null,
                ticketMarkdown: '',
              });
            })
            .finally(() => {
              pump();
            });
        }

        // Re-check if everything settled synchronously in the loop above.
        if (remaining.size === 0 && runningNodes.size === 0) {
          resolveAll();
        }
      };

      pump();
    });
  } finally {
    clearInterval(cancelPollTimer);
    activeRun.cleanup();
    // P1-07: Complete Drain shutdown once the DAG orchestrator itself exits and no active runs remain
    if (!skipLiveConfigCheck) {
      try {
        finalizeDrainIfIdle({ configPath, teamMdPath, runtimeDir });
      } catch {
        // Best-effort drain finalization.
      }
    }
  }

  const totalDurationMs = Date.now() - startedMs;
  const orderedResults = plan.topoOrder.map((id) => resultsById.get(id));
  const stats = summarizeBatchStats(orderedResults);
  const allOk = stats.counts.ok === stats.counts.total;
  const anyOk = stats.counts.ok > 0 || stats.counts.partial > 0;
  const batchStatus = allOk ? 'OK' : anyOk ? 'PARTIAL' : 'FAIL';

  const ticketMarkdown = formatBatchTicket({
    batchId,
    label: plan.label,
    status: batchStatus,
    durationMs: totalDurationMs,
    batchDir,
    nodeResults: orderedResults,
    stats,
  });

  const terminalNodes = orderedResults.filter(
    (r) => (plan.dependents.get(r.id)?.length || 0) === 0 && (r.redactedContent || r.content),
  );
  // P1-05: Persist redacted copies to disk so secrets restored for display are never rewritten to batch answer.md
  const diskFinalAnswer = terminalNodes
    .map((r) => `## 终端节点 [${r.id}] (${r.hitRoute})\n\n${r.redactedContent || r.content}`)
    .join('\n\n---\n\n');
  const displayFinalAnswer = terminalNodes
    .map((r) => `## 终端节点 [${r.id}] (${r.hitRoute})\n\n${r.content}`)
    .join('\n\n---\n\n');

  const compactNodes = orderedResults.map(
    ({ content: _omitContent, redactedContent: _omitRedacted, ticketMarkdown: _omitMd, ...rest }) => rest,
  );

  const summaryPayload = {
    version: 1,
    batchId,
    label: plan.label,
    ok: allOk,
    status: batchStatus,
    verdict: allOk ? 'COMPLETED' : anyOk ? 'PARTIAL' : 'FAILED',
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: totalDurationMs,
    batchDir,
    topoOrder: plan.topoOrder,
    stats,
    nodes: compactNodes,
  };

  fs.writeFileSync(path.join(batchDir, 'batch-summary.json'), `${JSON.stringify(summaryPayload, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(batchDir, 'ticket.md'), `${ticketMarkdown}\n`, 'utf8');
  if (diskFinalAnswer) {
    fs.writeFileSync(path.join(batchDir, 'answer.md'), `${diskFinalAnswer}\n`, 'utf8');
  }

  // P1-08: Mark batch trace with isAggregate: true so computeEfficiencyStats never double-counts node savings
  recordDispatchTrace(
    {
      runId: batchId,
      outDir: batchDir,
      isAggregate: true,
      startedAt,
      finishedAt: summaryPayload.finishedAt,
      channel: 'dag',
      taskLabel: plan.label,
      state: allOk ? 'completed' : anyOk ? 'partial' : 'failed',
      ok: allOk,
      durationMs: totalDurationMs,
      hitRoute: `dag(${stats.counts.ok}/${stats.counts.total})`,
      errorCategory: allOk ? null : 'dag-partial-or-failed',
      touchedFileCount: stats.touchedFiles.length,
      touchedFiles: stats.touchedFiles,
      savings: {
        savedAgTokens: stats.savedAgTokens,
        netSavedAgTokens: stats.netSavedAgTokens,
        savedAgTurns: stats.savedAgTurns,
        wastedTokens: stats.wastedTokens,
        wastedCredits: stats.wastedCredits,
        wastedQuotaPct: stats.wastedQuotaPct,
        agOrchestrationLossTokens: stats.agOrchestrationLossTokens,
        subagentCredits: stats.subagentCredits,
        subagentQuotaDeltaPct: stats.subagentQuotaDeltaPct,
        estimatedCredits: stats.subagentCredits,
      },
      attempts: orderedResults.map((r) => ({
        route: `${r.id}:${r.hitRoute}`,
        model: r.hitRoute,
        state: r.status === 'OK' ? 'completed' : r.status.toLowerCase(),
        ok: r.status === 'OK',
        errorCategory: r.status === 'OK' ? null : r.status.toLowerCase(),
        durationMs: r.durationMs,
      })),
    },
    runtimeDir,
  );

  return {
    ...summaryPayload,
    exitCode: allOk ? 0 : 1,
    answerPath: diskFinalAnswer ? path.join(batchDir, 'answer.md') : null,
    content: displayFinalAnswer,
    nodeResults: orderedResults,
    ticketMarkdown,
  };
}
