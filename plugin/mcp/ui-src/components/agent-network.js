import { esc } from './header-cockpit.js';
import { liveDagNodes, renderHeartbeat } from './dag-monitor.js';

const labels = ['任务指令', '上下文注入', '缓存命中', '模型输出', '空闲窗口'];
const states = { running: '运行中', waiting: '等待', completed: '完成', failed: '失败', skipped: '跳过', partial: '部分完成' };

export function contextSegments(node) {
  const c = node.contextBreakdown || {};
  const u = node.liveUsage || {};
  const cache = u.cachedInputTokens ?? c.cache ?? 0;
  const values = [c.prompt ?? Math.max(0, (u.inputTokens || 0) - cache), c.inject, cache, u.outputTokens ?? c.output];
  let left = Math.max(0, Number(c.contextWindow ?? 128000) || 0);
  const parts = values.map(value => {
    const size = Math.min(left, Math.max(0, Number(value) || 0));
    left -= size;
    return size;
  });
  return [...parts, left];
}

function contextBar(node) {
  const parts = contextSegments(node);
  const total = parts.reduce((a, b) => a + b, 0);
  return `<span class="an-bar">${parts.map((n, i) =>
    `<i title="${labels[i]} ${n}" style="width:${total ? n / total * 100 : 0}%"></i>`).join('')}</span>`;
}

export function linkedNodes(nodes, selected) {
  const result = new Set();
  if (!selected) return result;
  for (const upstream of [true, false]) {
    const seen = new Set();
    const queue = [selected];
    while (queue.length) {
      const id = queue.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      result.add(id);
      for (const n of nodes) {
        if (upstream && n.id === id) queue.push(...(n.dependsOn || []));
        if (!upstream && n.dependsOn?.includes(id)) queue.push(n.id);
      }
    }
  }
  return result;
}

function levels(nodes) {
  const pending = new Map(nodes.map(n => [n.id, n]));
  const rows = [];
  while (pending.size) {
    const ready = [...pending.values()].filter(n => !n.dependsOn?.some(id => pending.has(id)));
    if (!ready.length) ready.push(...pending.values());
    rows.push(ready);
    ready.forEach(n => pending.delete(n.id));
  }
  return rows;
}

function runCount(value) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

export function attemptProgress(run) {
  const total = runCount(run.totalCandidates);
  return total > 1 ? ` ${runCount(run.attemptIndex)}/${total}` : '';
}

function killButton(runId, label, ui) {
  const pending = ui.killingRunId === runId;
  return `<button class="btn xs danger" data-an-kill="${esc(runId)}"${pending ? ' disabled' : ''}>${pending ? '终止中…' : label}</button>`;
}

function details(n, batch, ui) {
  const runId = batch ? batch.runId + '-' + n.id : n.id;
  const routes = n.relayChain?.length ? n.relayChain : n.attempts?.map(a => a.route);
  const chain = routes?.length ? routes.join(' → ') : n.route || n.hitRoute || '待派发';
  const tokens = contextSegments(n).map((v, i) => labels[i] + ' ' + v).join(' · ');
  return `<div class="an-detail">
    <strong>${esc(n.id)}</strong> · ${tokens} Token
    <div>接力 ${runCount(n.relayCount)} 次 · ${esc(chain)}${n.liveCredits != null ? ' · ' + esc(n.liveCredits) + ' 积分' : ''}</div>
    <div>改动文件 ${esc(n.touchedFiles?.join('、') || '暂无')}</div>
    ${n.status === 'running' ? killButton(runId, '终止', ui) : ''}
    <button class="btn xs" data-an-load="${esc(runId)}" data-batch="${esc(batch?.runId || '')}">查看完整工单${batch ? ' / 协作事件' : ''}</button>
    ${ui.evidence?.runId === runId ? `<pre>${esc(ui.evidence.text)}</pre>` : ''}
  </div>`;
}

export function splitNetworkRuns(runs) {
  const dagBatches = runs.filter(r => r.channel === 'dag');
  const standaloneRuns = runs.filter(r => r.channel !== 'dag' &&
    !dagBatches.some(batch => r.runId?.startsWith(batch.runId + '-')));
  return { dagBatches, standaloneRuns };
}

export function renderAgentNetwork({ masterChannel = 'antigravity', dagBatches = [], standaloneRuns = [],
  allRuns = [], traces = [], uiState: ui = {}, compact = false }) {
  const tabs = dagBatches.map((b, i) => ({
    id: b.runId, batch: b, label: `DAG #${i + 1} (${b.nodes?.filter(n => !['waiting', 'running'].includes(n.status)).length || 0}/${b.nodes?.length || runCount(b.totalCandidates)})`,
  }));
  if (standaloneRuns.length) tabs.push({ id: '@solo', label: `独立并发 (${standaloneRuns.length})` });
  if (!tabs.length) return '';
  const tab = tabs.find(t => t.id === ui.batchId) || tabs[0];
  const nodes = tab.batch ? liveDagNodes(tab.batch, allRuns, traces)
    : standaloneRuns.map(r => ({ ...r, status: 'running', id: r.runId }));
  const visible = nodes.filter(n => !ui.runningOnly || n.status === 'running');
  const selected = visible.find(n => n.id === ui.selectedId && (!ui.batchId || tab.id === ui.batchId));
  const linked = linkedNodes(nodes, selected?.id);
  const card = n => {
    const status = states[n.status] || n.status || '等待';
    return `<button class="an-card${linked.has(n.id) ? ' linked' : selected ? ' dim' : ''}"
      aria-pressed="${selected === n}" data-an-id="${esc(n.id)}" data-running="${n.status === 'running'}"
      data-deps="${esc(JSON.stringify(n.dependsOn || []))}" data-lock="${esc(ui.locks ? n.writeBlockedBy || '' : '')}">
      <b>${n.status === 'running' ? renderHeartbeat(n) : ''} ${esc(n.label || n.taskLabel || n.id)}</b>
      <small>${esc(n.id)} · ${esc(n.writeBlockedBy ? '等待写锁 ' + n.writeBlockedBy : status)}</small>
      <small>${esc(n.route || n.hitRoute || n.model || '待派发')}</small>${contextBar(n)}
    </button>`;
  };
  const rows = levels(nodes).map((row, i) => {
    const cards = row.filter(n => visible.includes(n)).map(card).join('');
    return cards ? `<div class="an-level" style="--depth:${i}">${cards}</div>` : '';
  }).join('');
  return `<section class="agent-network${compact ? ' compact' : ''}" data-current="${esc(tab.id)}">
    <div class="an-tools"><strong>Agent 网络 · ${esc(masterChannel)}</strong>
      <button data-an-filter="all" aria-pressed="${!ui.runningOnly}">全部</button>
      <button data-an-filter="running" aria-pressed="${!!ui.runningOnly}">运行中</button>
      <button data-an-lock aria-pressed="${!!ui.locks}">写冲突叠层</button>
      ${tab.batch ? killButton(tab.batch.runId, '终止此 DAG', ui) : ''}
    </div>
    ${tabs.length > 1 ? `<div class="an-tabs">${tabs.map(t =>
      `<button data-an-tab="${esc(t.id)}" aria-pressed="${t === tab}" title="${esc(t.id)}">${esc(t.label)}</button>`).join('')}</div>` : ''}
    <div class="an-scroll"><div class="an-stage">
      ${compact ? '' : '<svg aria-hidden="true"></svg>'}${rows || '暂无运行中节点'}
    </div></div>
    <div class="an-key">${labels.map(label => `<span>${label}</span>`).join('')} · 窗口估算</div>
    ${selected ? details(selected, tab.batch, ui) : ''}
  </section>`;
}

const observers = new WeakMap();
export function drawAgentNetworkEdges(root) {
  observers.get(root)?.disconnect();
  observers.delete(root);
  const stage = root.querySelector('.an-stage');
  const svg = stage?.querySelector('svg');
  if (!svg) return;
  const cards = new Map([...stage.querySelectorAll('.an-card')].map(el => [el.dataset.anId, el]));
  function draw() {
    const origin = stage.getBoundingClientRect();
    svg.replaceChildren();
    function connect(from, to, lock) {
      if (!from) return;
      const a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
      const x = a.left + a.width / 2 - origin.left, y = a.bottom - origin.top;
      const u = b.left + b.width / 2 - origin.left, v = (lock ? b.bottom : b.top) - origin.top;
      const mid = lock ? Math.max(y, v) + 28 : (y + v) / 2;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', `M${x},${y} C${x},${mid} ${u},${mid} ${u},${v}`);
      const linked = from.classList.contains('linked') && to.classList.contains('linked');
      path.setAttribute('stroke', lock ? '#ffac51' : linked ? '#71ffd6' : to.dataset.running === 'true' ? '#70bbff' : '#9587db');
      if (to.dataset.running === 'true') path.classList.add('flow');
      if (!lock && (from.classList.contains('dim') || to.classList.contains('dim'))) path.setAttribute('opacity', '.2');
      svg.append(path);
    }
    for (const to of cards.values()) {
      for (const id of JSON.parse(to.dataset.deps)) connect(cards.get(id), to, false);
      if (to.dataset.lock) connect(cards.get(to.dataset.lock), to, true);
    }
  }
  draw();
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(draw);
    observer.observe(stage);
    cards.forEach(el => observer.observe(el));
    observers.set(root, observer);
  }
}

export function bindAgentNetworkEvents(root, callbacks) {
  const network = root.querySelector('.agent-network');
  if (!network) return;
  network.onclick = event => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    const d = button.dataset;
    if (d.anId) callbacks.onSelectNode(d.anId, network.dataset.current);
    if (d.anTab) callbacks.onSwitchBatch(d.anTab);
    if (d.anFilter) callbacks.onFilter(d.anFilter === 'running');
    if ('anLock' in d) callbacks.onToggleLocks();
    if (d.anKill) callbacks.onKillRun(d.anKill);
    if (d.anLoad) callbacks.onLoadEvidence(d.anLoad, d.batch);
  };
}
