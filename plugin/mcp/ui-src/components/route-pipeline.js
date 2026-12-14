function esc(v) {
  return String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function fmtCooldownMmSs(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function routeCooldown(entry, now = Date.now()) {
  if (!entry?.cooldownUntil) return null;
  const end = Date.parse(entry.cooldownUntil);
  if (!(end > now)) return null;
  const duration = end - Date.parse(entry.lastFailureAt);
  return {
    reason: entry.lastCategory || 'cooldown',
    remainingSec: Math.ceil((end - now) / 1000),
    percent: duration > 0 ? Math.min(100, 100 * (end - now) / duration) : 100,
    untilIso: entry.cooldownUntil,
  };
}

export function checkModelActive(config, model, overrides = {}) {
  const masterEnabled = overrides.enabled ?? config.enabled;
  if (!masterEnabled) return { active: false, reason: '总开关关闭' };
  if (overrides.enabled === undefined && config.draining) return { active: false, reason: '优雅停机中' };
  if (!model) return { active: true }; // Custom routes are allowed by the registry.
  const ch = config.channels?.[model.channel];
  const disabledChannels = new Set(overrides.disabledChannels || []);
  if ((ch && !ch.enabled) || disabledChannels.has(model.channel)) {
    return { active: false, reason: '渠道关闭' };
  }
  if (!model.enabled) return { active: false, reason: '已停用' };
  const budgetMode = overrides.budgetMode ?? config.budgetMode;
  if (budgetMode === 'free-only' && !model.free) return { active: false, reason: '零费用过滤' };
  if (budgetMode === 'low-cost' && !model.free && (model.multiplier == null || model.multiplier > 0.35)) {
    return { active: false, reason: '低倍率过滤' };
  }
  if (
    overrides.ofmGatewayOnline === false &&
    (model.channel === 'ofm-eac' || model.channel === 'ofm-minimax')
  ) {
    return { active: false, reason: '需本机网关', gatewayBlocked: true };
  }
  return { active: true };
}

function resolveTaskBudgetClient(config, task, overrides, quotaState) {
  let baseMode;
  if (overrides.budgetMode) baseMode = overrides.budgetMode;
  else if (task?.budgetPolicy && task.budgetPolicy !== 'inherit') baseMode = task.budgetPolicy;
  else baseMode = config?.budgetMode || 'all';

  const downgradeOn = Boolean(overrides.forceSoftCap || quotaState?.downgradeActive);
  const downgradeTarget = quotaState?.downgradeTarget || config?.quotaPolicy?.downgradeTarget || 'free-only';
  let effectiveMode = baseMode;
  let softCapDowngraded = false;
  if (downgradeOn && !task?.isCore) {
    const rank = { 'free-only': 0, 'low-cost': 1, all: 2 };
    if ((rank[downgradeTarget] ?? 0) < (rank[baseMode] ?? 2)) {
      effectiveMode = downgradeTarget;
      softCapDowngraded = true;
    }
  }
  return { baseMode, effectiveMode, softCapDowngraded };
}

export function evaluateRoutePipeline(config, task, overrides = {}, { quotaState, health } = {}, now = Date.now()) {
  const resolved = resolveTaskBudgetClient(config, task, overrides, quotaState);
  const effOverrides = { ...overrides, budgetMode: resolved.effectiveMode };
  let effectiveIndex = -1;
  let effectiveRoute = null;
  const nodes = (task.chain || []).map((routeId, idx) => {
    const m = config.models?.find(model => model.id === routeId);
    const act = !m && routeId.startsWith('free-api/') ? { active: false, reason: '直连渠道未启用或模型未注册' }
      : checkModelActive(config, m, effOverrides);
    if (!act.active) {
      return {
        routeId,
        index: idx,
        model: m,
        status: act.gatewayBlocked ? 'gateway-offline' : 'disabled',
        reason: resolved.softCapDowngraded && /过滤/.test(act.reason) ? `软上限 · ${act.reason}` : act.reason,
        isEffectivePrimary: false,
      };
    }
    const cd = routeCooldown(health?.routes?.[routeId], now);
    if (cd) {
      return {
        routeId,
        index: idx,
        model: m,
        status: 'cooling-down',
        reason: `冷却 ${fmtCooldownMmSs(cd.remainingSec)}`,
        cooldown: cd,
        isEffectivePrimary: false,
      };
    }
    const isFirst = effectiveIndex === -1;
    if (isFirst) {
      effectiveIndex = idx;
      effectiveRoute = routeId;
    }
    return {
      routeId,
      index: idx,
      model: m,
      status: isFirst ? 'effective' : 'backup-ready',
      reason: isFirst ? '生效 #1' : '备选',
      isEffectivePrimary: isFirst,
    };
  });

  const allBlocked = effectiveRoute === null;
  const fallbackTriggered = !allBlocked && effectiveIndex > 0;
  return {
    effectiveRoute,
    effectiveIndex,
    effectiveBudgetMode: resolved.effectiveMode,
    softCapDowngraded: resolved.softCapDowngraded,
    fallbackTriggered,
    allBlocked,
    nodes,
  };
}

export function cooldownTitle(cd) {
  const category = { 'rate-limited': '429', 'quota-exceeded': '额度限制' }[cd.reason] || cd.reason;
  return `${category} · 剩余 ${fmtCooldownMmSs(cd.remainingSec)}`;
}

export function renderRoutePipeline(nodes, {
  taskIndex = 0, taskName = '', compact = false, preview = false, renderLatencyPill = () => '',
} = {}) {
  const tIdx = Number(taskIndex);
  const blocked = node => node?.status === 'disabled' || node?.status === 'gateway-offline';
  const stops = nodes.map((node, cIdx) => {
    const m = node.model;
    const label = esc(m?.label || node.label || node.routeId);
    const primary = node.status === 'effective';
    const cooling = node.status === 'cooling-down';
    const skipped = blocked(node);
    const state = primary ? 'is-effective' : cooling ? 'is-cooling' : skipped ? 'is-blocked' : 'is-ready';
    const bypass = skipped || blocked(nodes[cIdx - 1]);
    const cd = node.cooldown || node;
    const signal = cooling
      ? `<span class="pipeline-signal" data-pipeline-cd="${esc(node.routeId)}" title="${esc(cooldownTitle(cd))}"
           style="--remaining:${Number(cd.percent ?? 100)}%"></span>`
      : '<span class="pipeline-signal"></span>';
    if (preview) {
      return `<span class="pipeline-stop ${state}${bypass ? ' bypass' : ''}" title="${label} · ${esc(node.reason)}">
        ${signal}<span class="num">#${cIdx + 1}</span>
      </span>`;
    }
    const status = cooling
      ? `<span class="num" data-cd-route="${esc(node.routeId)}">冷却 ${fmtCooldownMmSs(cd.remainingSec)}</span>
         <button class="btn xs" data-reset-route="${esc(node.routeId)}" title="立即解封 ${label}">立即解封</button>`
      : primary ? '生效' : skipped ? esc(node.reason) : '备选';
    return `
      <div class="chain-item pipeline-node ${state}${bypass ? ' bypass' : ''}" draggable="true"
           data-drag-task="${tIdx}" data-drag-idx="${cIdx}">
        <div class="pipeline-head">
          ${signal}
          <span class="rank-badge ${primary ? 'effective' : ''} num">#${cIdx + 1}</span>
          <strong class="truncate ${skipped ? 'strike' : ''}" title="${label}">${label}</strong>
          ${compact ? '' : '<span class="drag-handle" title="拖拽排序">⋮⋮</span>'}
        </div>
        <div class="pipeline-meta">
          ${m?.costTag ? `<span class="pill ${m.free ? 'ok' : 'muted'}">${esc(m.costTag)}</span>` : ''}
          ${compact ? '' : renderLatencyPill(node.routeId)}
          <span class="pipeline-status">${status}</span>
        </div>
        <div class="chain-actions">
          ${cIdx > 0 ? `<button class="btn xs top-btn" data-move-top="${tIdx}:${cIdx}" title="置顶为 #1">Top</button>` : ''}
          <button class="btn icon xs" data-move-up="${tIdx}:${cIdx}" ${cIdx === 0 ? 'disabled' : ''} title="上移">↑</button>
          <button class="btn icon xs" data-move-down="${tIdx}:${cIdx}" ${cIdx === nodes.length - 1 ? 'disabled' : ''} title="下移">↓</button>
          <button class="btn icon xs danger" data-remove-chain="${tIdx}:${cIdx}" title="移除">×</button>
        </div>
      </div>`;
  });
  return `<div class="chain-list route-pipeline${preview ? ' pipeline-preview' : ''}" data-chain-task="${tIdx}" role="group" aria-label="${esc(taskName)} 回退链">
    ${stops.join('')}
  </div>`;
}
