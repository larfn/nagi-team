import { esc } from './header-cockpit.js';

// The batch ticket preserves dependencies that the compact trace omits.
export function parseDagTicket(text = '') {
  const nodes = [];
  for (const line of text.split(/\r?\n/)) {
    const row = line.match(/^\|\s*`([^`]+)`\s*\|\s*L\d+\s*\|\s*([^|]+)\|\s*\*\*(\w+)\*\*\s*\|/);
    if (!row) continue;
    const deps = row[2].trim();
    nodes.push({ id: row[1], dependsOn: deps === '-' ? [] : deps.split(/,\s*/), status: row[3] });
  }
  return nodes;
}

export function liveDagNodes(batch, runs, traces) {
  const nodes = new Map((batch.nodes || batch.tasks || []).map(n => [n.id, n]));
  const prefix = batch.runId + '-';
  const merge = (id, patch) => nodes.set(id, { ...nodes.get(id), ...patch, id });
  for (const trace of traces) {
    if (trace.runId?.startsWith(prefix)) {
      const state = nodeState(trace);
      const status = ['waiting', 'running'].includes(state) ? (trace.ok ? 'completed' : 'failed') : trace.status || trace.state;
      merge(trace.runId.slice(prefix.length), { ...trace, status });
    }
  }
  const running = batch.phase?.match(/运行中:\s*(.+)$/)?.[1];
  for (const id of running?.split(/,\s*/) || []) {
    merge(id, { status: 'running', updatedAt: nodes.get(id)?.updatedAt || batch.updatedAt });
  }
  for (const run of runs) {
    if (run.runId?.startsWith(prefix)) merge(run.runId.slice(prefix.length), { ...run, status: 'running' });
  }
  return [...nodes.values()];
}

function layout(nodes) {
  const remaining = new Map(nodes.map(n => [n.id, n]));
  const columns = [];
  while (remaining.size) {
    const ready = [...remaining.values()].filter(n => !n.dependsOn?.some(id => remaining.has(id)));
    // Keep malformed/cyclic snapshots visible without looping.
    const column = ready.length ? ready : [...remaining.values()];
    columns.push(column);
    for (const n of column) remaining.delete(n.id);
  }
  return columns;
}

function nodeState(node) {
  switch (String(node.status || node.state).toLowerCase()) {
    case 'running': case 'active': return 'running';
    case 'ok': case 'completed': case 'success': return 'done';
    case 'fail': case 'failed': case 'error': return 'failed';
    case 'partial': return 'partial';
    case 'skipped': case 'skip': return 'skipped';
    default: return 'waiting';
  }
}

export function renderHeartbeat(node, now = Date.now()) {
  const last = Date.parse(node.lastActivityAt || node.lastOutputAt || node.updatedAt || node.startedAt);
  const age = Math.max(0, Math.floor((now - last) / 1000));
  const recent = age <= 30;
  const title = Number.isFinite(age) ? `最近更新 ${age} 秒前` : '暂无心跳时间';
  return `<span class="dag-heartbeat${recent ? ' is-fresh' : ''}" title="${title}" aria-label="${title}"></span>`;
}

export function renderDagMonitor(batch, { now = Date.now() } = {}) {
  const nodes = batch.nodes || [];
  const columns = layout(nodes);
  const width = 134, height = 50, gap = 38, stride = width + gap, step = height + 10;
  const rows = Math.max(1, ...columns.map(c => c.length));
  const positions = new Map();
  columns.forEach((column, i) => column.forEach((n, j) => {
    positions.set(n.id, { x: i * stride, y: 14 + (j + (rows - column.length) / 2) * step });
  }));
  const edges = [];
  const cards = nodes.map(n => {
    const { x, y } = positions.get(n.id);
    for (const dep of n.dependsOn || []) {
      const from = positions.get(dep);
      if (!from || from.x >= x) continue;
      const a = from.x + width, b = from.y + height / 2, end = y + height / 2;
      const path = x - a > gap
        ? `M${a} ${b} h14 V5 H${x - 14} V${end} H${x}`
        : `M${a} ${b} C${a + 20} ${b} ${x - 20} ${end} ${x} ${end}`;
      edges.push(`<path class="dag-edge" d="${path}"/>`);
    }
    const status = nodeState(n);
    const pending = n.dependsOn?.filter(id => nodeState(nodes.find(v => v.id === id) || {}) !== 'done');
    const label = {
      done: '✓ 已完成', failed: '✕ 失败', partial: '部分完成', skipped: '⛔ 已跳过',
      waiting: pending?.length ? '⏳ 等 ' + pending.join(', ') : '⏳ 排队中',
      running: '运行中',
    }[status];
    return `<div class="dag-node is-${status}" style="left:${x}px;top:${y}px;width:${width}px;height:${height}px"
      title="${esc([n.id, n.label || n.taskLabel, label, n.reason].filter(Boolean).join(' · '))}">
      <strong class="truncate">${esc(n.id)}</strong>
      <span class="truncate">${status === 'running' ? renderHeartbeat(n, now) : ''}${esc(label)}</span></div>`;
  });
  const canvasWidth = columns.length * stride - gap;
  const incomplete = nodes.some(n => !Array.isArray(n.dependsOn)) || batch.totalCandidates > nodes.length;
  const progress = batch.phase?.match(/DAG (?:初始化 )?(\d+)\/(\d+)/);
  const queued = progress && incomplete
    ? Number(progress[2]) - Number(progress[1]) - nodes.filter(n => nodeState(n) === 'running').length : 0;
  return `<section class="dag-monitor" data-dag-id="${esc(batch.runId || batch.batchId)}">
    <div class="dag-title"><strong class="truncate">${esc(batch.label || batch.taskLabel || 'DAG 批次')}</strong>
      <span class="muted">${esc(batch.phase || batch.state || batch.status)}</span></div>
    ${cards.length ? `<div class="dag-scroll"><div class="dag-canvas" style="width:${canvasWidth}px;height:${rows * step + 10}px">
      <svg aria-hidden="true" width="100%" height="100%">${edges.join('')}</svg>${cards.join('')}</div></div>` : ''}
    ${queued > 0 ? `<span class="pill muted">⏳ ${queued} 个节点待调度</span>` : ''}
    ${incomplete || !cards.length ? '<small class="muted">仅显示已上报的节点，完整依赖见批次工单。</small>' : ''}
  </section>`;
}

export function renderDagHistory(trace, expanded) {
  if (!trace) return '';
  const open = expanded?.id === trace.runId;
  return `<div class="dag-history">
    <button class="truncate" id="btnDagHistory" aria-expanded="${open}">${open ? '▾' : '▸'} 最近 DAG · ${esc(trace.taskLabel || trace.runId)}</button>
    ${open ? renderDagMonitor({ ...trace, nodes: expanded.nodes }) : ''}
    ${open && expanded.loading ? '<small class="muted">正在读取批次工单…</small>' : ''}
  </div>`;
}
