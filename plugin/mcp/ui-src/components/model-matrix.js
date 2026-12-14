import { esc, fmtSec } from './header-cockpit.js';
import { checkModelActive, fmtCooldownMmSs, routeCooldown } from './route-pipeline.js';

const labels = { free: '免费', low: '低倍率', flagship: '旗舰', cooling: '冷却', disabled: '禁用' };

export function renderModelViewToggle(table) {
  return `<button class="btn xs" id="btnToggleModelView">${table ? '切回点阵视图' : '展开完整表格'}</button>`;
}

export function renderModelMatrix(data, { models = data.config.models, selected, probingRoute, now = Date.now() } = {}) {
  const groups = new Map([['Codex', []], ['CodeBuddy', []], ['DSH OFM', []], ['第三方免费 API', []]]);
  for (const model of models) {
    const group = model.channel === 'codex' ? 'Codex' : model.channel === 'codebuddy' ? 'CodeBuddy'
      : model.channel === 'free-api' ? '第三方免费 API' : 'DSH OFM';
    groups.get(group).push(model);
  }
  if (!models.length) return '';
  const legend = Object.entries(labels).map(([key, text]) =>
    `<span class="matrix-mark is-${key}">${text}</span>`).join('');
  const sections = [];
  for (const [name, items] of groups) {
    if (!items.length) continue;
    const pills = items.map(m => {
      const entry = data.health?.routes?.[m.id];
      const cd = routeCooldown(entry, now);
      const { active, reason } = checkModelActive(data.config, m);
      const tone = !active ? 'disabled' : cd ? 'cooling' : m.free ? 'free'
        : m.multiplier != null && m.multiplier <= 0.35 ? 'low' : 'flagship';
      const open = selected === m.id;
      const title = [m.label, m.costTag, reason || labels[tone]].filter(Boolean).join(' · ');
      return `<button class="model-capsule matrix-mark is-${tone}" data-matrix-model="${esc(m.id)}"
        aria-haspopup="dialog" aria-expanded="${open}" title="${esc(title)}">
        <span class="truncate">${esc(m.label || m.modelId || m.id)}</span></button>${open
          ? renderPopover(m, entry, cd, data.efficiency?.modelLatencies?.[m.id], reason, probingRoute) : ''}`;
    });
    sections.push(`<section class="matrix-group"><h3>${name} <span class="muted num">${items.length}</span></h3>
      <div class="matrix-pool">${pills.join('')}</div></section>`);
  }
  return `<div class="model-matrix"><div class="matrix-legend">${legend}</div>${sections.join('')}</div>`;
}

function renderPopover(m, entry, cd, latency, reason, probingRoute) {
  const id = esc(m.id);
  const recent = entry?.recentOutcomes || [];
  const rate = recent.length ? Math.round(recent.filter(v => v === 1).length * 100 / recent.length) + '%' : '—';
  return `<div class="model-popover" role="dialog" aria-label="${esc(m.label)}">
    <div><strong class="truncate">${esc(m.label)}</strong>
      <button class="switch sm ${m.enabled ? 'on' : ''}" role="switch" aria-label="启用模型"
        aria-checked="${!!m.enabled}" data-toggle-model="${id}"></button>
      <button class="btn xs ghost" id="btnCloseModel" aria-label="关闭">×</button></div>
    <code>${id}</code>
    <div class="muted">${esc([m.costTag, reason].filter(Boolean).join(' · '))}
      ${cd ? `<span class="pill warn num" data-cd-route="${id}">冷却 ${fmtCooldownMmSs(cd.remainingSec)}</span>` : ''}</div>
    <div class="num">近期延迟 ${latency?.sampleCount ? fmtSec(latency.avgDurationMs) : '—'} · 成功率 ${rate}</div>
    <div>${m.channel === 'free-api' ? '' : `<button class="btn xs" data-probe-route="${id}" ${probingRoute ? 'disabled' : ''}>
      ${probingRoute === m.id ? '探测中…' : '一键探活'}</button>`}
      ${cd ? `<button class="btn xs primary" data-reset-route="${id}">立即解封</button>` : ''}
      ${reason === '渠道关闭' ? `<button class="btn xs" data-toggle-channel="${esc(m.channel)}">开启渠道</button>` : ''}</div>
  </div>`;
}

export function positionModelPopover() {
  const panel = document.querySelector('.model-popover');
  if (!panel) return;
  const anchor = document.querySelector('.model-capsule[aria-expanded="true"]');
  if (!anchor) return;
  // Keep the fixed panel outside the shell's clipping and container-query context.
  const root = document.getElementById('app');
  if (panel.parentElement !== root) root.append(panel);
  const box = anchor.getBoundingClientRect();
  const top = box.bottom + 5;
  const below = top + panel.offsetHeight < window.innerHeight;
  panel.style.left = Math.max(8, Math.min(box.left, document.documentElement.clientWidth - panel.offsetWidth - 8)) + 'px';
  panel.style.top = Math.max(8, Math.min(window.innerHeight - panel.offsetHeight - 8,
    below ? top : box.top - panel.offsetHeight - 5)) + 'px';
}

export function bindModelMatrix(state, render, root = document) {
  root.getElementById('btnToggleModelView')?.addEventListener('click', () => {
    state.modelTable = !state.modelTable;
    state.matrixModel = null;
    render();
  });
  root.querySelectorAll('[data-matrix-model]').forEach(button => button.addEventListener('click', () => {
    const id = button.dataset.matrixModel;
    state.matrixModel = state.matrixModel === id ? null : id;
    render();
    root.querySelector('.model-popover [role="switch"]')?.focus({ preventScroll: true });
  }));
  root.getElementById('btnCloseModel')?.addEventListener('click', () => closeModelPopover(state));
}

export function closeModelPopover(state) {
  const panel = document.querySelector('.model-popover');
  state.matrixModel = null;
  if (!panel) return;
  const anchor = document.querySelector('.model-capsule[aria-expanded="true"]');
  anchor?.setAttribute('aria-expanded', 'false');
  if (panel.contains(document.activeElement)) anchor?.focus({ preventScroll: true });
  panel.remove();
}
