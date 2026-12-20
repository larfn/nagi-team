export function esc(v) {
  return String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function fmtNum(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(v);
}

export function fmtSec(ms) {
  if (ms == null || !(Number(ms) > 0)) return '-';
  return `${(Number(ms) / 1000).toFixed(1)}s`;
}

function fmtReset(iso, hint) {
  if (!iso) return hint || '未知';
  const ms = Date.parse(iso) - Date.now();
  const d = new Date(iso);
  const hhmm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (ms <= 0) return `已重置 (${hhmm})`;
  const mins = Math.ceil(ms / 60000);
  if (mins < 60) return `${mins}m (${hhmm})`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hrs < 24) return `${hrs}h${rem}m (${hhmm})`;
  const days = Math.floor(hrs / 24);
  return `${days}天${hrs % 24}h`;
}

export function cockpitMasterLabel({ config, efficiency } = {}) {
  const master = String(config?.masterChannel || 'antigravity').trim().toLowerCase();
  const effMaster = String(efficiency?.masterChannel || '').trim().toLowerCase();
  const alignedLabel = !effMaster || effMaster === master ? efficiency?.masterLabel : null;
  if (master === 'codex') return alignedLabel || 'Codex';
  if (master === 'dsh') return alignedLabel?.split(' / ')[0] || 'DSH';
  return 'AG';
}

export function formatChannelWasteLine(byChannel, agLossTokens, fallbackCalls, masterLabel = 'AG') {
  const { codex, codebuddy, free, account } = byChannel ?? {};
  const parts = [];
  if (codex && (codex.calls > 0 || codex.quotaDeltaPct > 0)) {
    const quota = codex.quotaDeltaPct > 0 ? ` 5h -${codex.quotaDeltaPct}%` : '';
    parts.push(`Codex${quota} (${codex.calls ?? 0}次)`);
  }
  if (codebuddy && (codebuddy.calls > 0 || codebuddy.credits > 0)) {
    parts.push(`CB ${fmtNum(codebuddy.credits)}积分 (${codebuddy.calls ?? 0}次)`);
  }
  if (free?.calls > 0) parts.push(`免费池 ${free.calls}次(仅耗时)`);
  if (account?.calls > 0) parts.push(`MiniMax账号 ${account.calls}次`);
  if (parts.length === 0) parts.push(fallbackCalls > 0 ? `失败 ${fallbackCalls}次` : '子代理零损耗');
  if (agLossTokens > 0) parts.push(`${masterLabel}编排 -${fmtNum(agLossTokens)} tok`);
  return parts.join(' · ');
}

const channels = [
  ['free', '免费池', 'OFM / CodeBuddy 免费'],
  ['codebuddy', 'CodeBuddy 低倍率', 'CodeBuddy 低倍率'],
  ['codex', 'Codex 订阅', 'Codex 订阅'],
  ['other', '其他 / 未归因', '其他渠道或超出近期明细的记录'],
];

function sourceOf(row, model) {
  const route = row.route || '';
  const channel = row.channel || model?.channel || '';
  if (channel === 'codex' || route.startsWith('codex/')) return 'codex';
  // P2-05: Keep MiniMax account-billed routes separate from zero-cost free pools.
  if (row.billingType === 'account' || channel === 'ofm-minimax' || route.startsWith('minimax/')) return 'other';
  if (row.billingType === 'free' || model?.free || channel === 'ofm-kilo' || channel === 'ofm-eac' ||
      route.startsWith('our-free-model/') || route === 'codebuddy/hy4flash-free') return 'free';
  if ((channel === 'codebuddy' || route.startsWith('codebuddy/')) &&
      (model?.multiplier == null || model.multiplier <= 0.35)) return 'codebuddy';
  return 'other';
}

// Match computeEfficiencyStats' UTC day boundaries and fallback for older ledger rows.
function collectSavings(data, now) {
  const models = new Map((data.config?.models || []).map(m => [m.id, m]));
  const today = new Date(now).toISOString().slice(0, 10);
  const start = new Date(now - 6 * 86400000).toISOString().slice(0, 10);
  const empty = () => Object.fromEntries(channels.map(([key]) => [key, { saved: 0, cached: 0 }]));
  const periods = { today: empty(), weekly: empty() };
  for (const row of data.ledger?.recent || []) {
    const day = String(row.at || '').slice(0, 10);
    if (!row.ok || day < start || day > today) continue;
    const key = sourceOf(row, models.get(row.route));
    const input = Math.max(0, Number(row.inputTokens) || 0);
    const cached = Math.min(input || Infinity, Math.max(0, Number(row.cachedInputTokens) || 0));
    const tokens = Math.max(0, input - cached) + Math.round(cached * 0.1) + (Number(row.outputTokens) || 0);
    const saved = Math.max(0, Number(row.savedAgTokens) || 0) || Math.max(0, Math.round(tokens * 1.15) - 350);
    for (const period of day === today ? ['today', 'weekly'] : ['weekly']) {
      periods[period][key].saved += saved;
      periods[period][key].cached += cached;
    }
  }
  return periods;
}

function renderNetRoi(eff, savings, masterLabel) {
  return ['today', 'weekly'].map(key => {
    const period = key === 'today' ? '今日' : '近 7 日';
    const net = key === 'today' ? eff.signedNetSavedAgTokens ?? eff.netSavedAgTokens
      : eff.weeklySignedNetSavedAgTokens ?? eff.weeklyNetSavedAgTokens;
    const loss = eff[key + 'AgLossTokens'] || 0;
    const yieldPct = key === 'today' ? eff.effectiveYieldPct : eff.weeklyEffectiveYieldPct;
    const waste = formatChannelWasteLine(eff[key + 'WastedByChannel'], loss, eff[key + 'WastedCalls'], masterLabel);
    const parts = savings[key];
    const known = Object.values(parts).reduce((sum, p) => sum + p.saved, 0);
    const total = Math.max(known, eff[key + 'SavedAgTokens'] ?? (net ?? 0) + loss);
    // Daily totals can outlive ledger.recent. Do not assign the gap to a paid or free channel.
    parts.other.saved += total - known;
    const signed = net ?? total - loss;
    const groups = channels.filter(([id]) => id !== 'other' || parts.other.saved);
    const title = [
      `${period}成功派单合计 ${total} tok，扣除 ${masterLabel} 编排损耗 ${loss} tok，净省 ${signed} tok`,
      ...groups.map(([id, , label]) => `${label} ${parts[id].saved} tok · 明细含缓存 ${parts[id].cached} tok`),
      '缓存输入按 10% 折算去水分，已记录的省量不重复折算',
    ].join('\n');
    return `
      <div class="kpi-tile roi-tile">
        <div class="meter-head">
          <span>${period}净省 ${esc(masterLabel)} · 有效产出率</span>
          <strong class="num ${signed < 0 ? 'roi-loss' : ''}">${signed < 0 ? '-' : ''}${fmtNum(Math.abs(signed))} tok · ${fmtNum(yieldPct)}%</strong>
        </div>
        <div class="roi-energy" role="img" title="${esc(title)}" aria-label="${esc(title)}">
          ${groups.map(([id]) => `<span class="roi-segment roi-${id}" style="flex-grow:${parts[id].saved}"></span>`).join('')}
        </div>
        <div class="roi-legend num">${groups.map(([id, label]) =>
          `<span class="roi-${id}">${label} ${fmtNum(parts[id].saved)}</span>`).join('')}</div>
        <div class="kpi-sub num">${esc(waste)}</div>
      </div>`;
  }).join('');
}

function meter(name, value, tone = '') {
  const pct = Math.max(0, Math.min(100, Number(value) || 0));
  return `<div class="meter thin ${name}"><div class="meter-fill ${tone}" style="width:${pct}%"></div></div>`;
}

function renderCodex(cx, enabled, compact, pulse) {
  const [tone, status] = !enabled ? ['muted', '已关闭']
    : cx.status === 'exhausted' ? ['danger', '5h 耗尽']
    : cx.status === 'unauthenticated' ? ['danger', '待登录']
    : cx.status === 'cooling-down' ? ['warn', '冷却中'] : ['ok', '就绪'];
  return `
    <section class="card cockpit-codex${pulse ? ' codex-pulse' : ''}">
      <div class="card-head">
        <h3 class="card-title">Codex CLI <span class="muted">${esc(cx.planType)}</span></h3>
        <span class="pill ${tone}">${status}</span>
      </div>
      ${[['5h', cx.primaryWindow], ['7d', cx.secondaryWindow]].map(([label, window]) => {
        const rem = window?.remainingPercent;
        const reset = fmtReset(window?.resetsAt, window?.resetHint);
        return `<div class="meter-row" title="重置 ${esc(reset)}">
          <div class="meter-head">
            <span>${label} ${label === '5h' ? '窗口' : '周限额'}</span>
            ${compact ? '' : `<span class="muted num">重置 ${esc(reset)}</span>`}
            <strong class="num">${rem != null ? `剩 ${esc(rem)}%` : '--'}</strong>
          </div>
          ${meter('codex-' + label, rem, rem <= 5 ? 'danger' : rem <= 25 ? 'warn' : '')}
        </div>`;
      }).join('')}
      ${compact ? '' : `
        <div class="kv-grid">
          <div><div class="kv-label">额外 Credits</div><div class="kv-val num">${esc(cx.credits?.balance ?? '0')}</div></div>
          <div><div class="kv-label">最近 Token</div><div class="kv-val num">${fmtNum(cx.latestSessionTokens)}</div></div>
        </div>
      `}
    </section>`;
}

function renderAntigravity(ag, masterChannel, compact, enabled = true) {
  const [tone, statusLabel] = !enabled ? ['muted', '已关闭']
    : ag.status === 'ready' ? ['ok', ag.statusLabel || '本机就绪']
    : ag.status === 'cooling-down' ? ['warn', ag.statusLabel || '冷却中']
    : ag.status === 'offline' ? ['danger', ag.statusLabel || '未检测到本机 AG']
    : ['muted', ag.statusLabel || '待探测'];
  const rem = ag.remainingPercent;
  const calibrated = Number.isFinite(rem) && rem >= 0 && rem <= 100;
  const master = masterChannel === 'codex' ? 'Codex' : 'DSH';
  return `
    <section class="card cockpit-ag" title="${esc(ag.note)}">
      <div class="card-head">
        <h3 class="card-title">Antigravity <span class="muted">(AG 额度)</span></h3>
        <span class="pill ${tone}">${esc(statusLabel)}</span>
      </div>
      <div class="meter-row">
        <div class="meter-head"><span>剩余额度</span><strong class="num">${calibrated ? esc(rem) + '%' : '未校准'}</strong></div>
        ${calibrated ? meter('ag-balance', rem, rem <= 5 ? 'danger' : rem <= 25 ? 'warn' : '') : ''}
      </div>
      <div class="meter-head num">
        ${ag.totalCalls || ag.totalTokens
          ? `<span>今日 AG ${esc(ag.todayCalls ?? 0)} 次</span><span>${ag.todayTokensPartial ? '≥ ' : ''}${fmtNum(ag.todayTokens)} tok</span>`
          : `<span>今日 ${master} 分流</span><span>${esc(ag.todaySavedAgTurns ?? 0)} 轮 · ${fmtNum(ag.todaySavedAgTokens)} tok</span>`}
      </div>
      ${compact ? '' : `
        <div class="kv-grid">
          <div><div class="kv-label">AG 累计调用</div><div class="kv-val num">${esc(ag.totalCalls ?? 0)}</div></div>
          <div><div class="kv-label">AG 累计 Token</div><div class="kv-val num">${fmtNum(ag.totalTokens)}</div></div>
          <div><div class="kv-label">冷却路线</div><div class="kv-val num">${esc(ag.activeCooldownCount ?? 0)}</div></div>
        </div>
      `}
    </section>`;
}

function renderCheckin(checkin) {
  if (!checkin) return '';
  if (checkin.error) return `<span class="pill warn">${esc(checkin.error)}</span>`;
  const summary = checkin.slots.map(s => {
    const time = s.checkedAt ? new Date(s.checkedAt).toLocaleTimeString('zh-CN') : '';
    return [s.label, s.ok ? '已签' : s.message, time, s.pointsGained ? '+' + s.pointsGained + ' 积分' : ''].filter(Boolean).join(' · ');
  }).join('\n');
  if (checkin.allSigned) return `<span class="pill ok" tabindex="0" title="${esc(summary)}">✓ 今日已签</span>`;
  return `<button class="pill info" id="btnCbCheckin" title="${esc(summary)}" aria-expanded="false"
    aria-controls="cbCheckinPanel">今日未签 · 去签到</button>`;
}

function renderCheckinPanel(checkin) {
  if (!checkin || checkin.allSigned || checkin.error) return '';
  const pending = checkin.slots.filter(s => !s.ok);
  return `<div id="cbCheckinPanel" hidden>
    <div class="meter-head">
      <span class="num">已签 ${checkin.signedCount}/${checkin.totalSlots}</span>
      <button class="btn xs" id="btnCheckinAll">批量签到 / 打开控制台</button>
    </div>
    <div class="muted">请核对浏览器登录账号，完成签到后再确认。余额留空则仅标记。</div>
    <code>${esc(checkin.consoleUrl)}</code>
    ${pending.map(s => `<form class="checkin-slot" data-checkin-slot="${esc(s.slotId)}" data-expected-date="${esc(checkin.date)}">
      <strong>${esc(s.label)}</strong><span class="muted">${esc(s.message)}</span>
      <input class="input num" name="pointsGained" type="number" step="any" min="0" placeholder="获得积分" aria-label="签到获得积分" />
      <input class="input num" name="officialRemaining" type="number" step="any" min="0" placeholder="最新余额" aria-label="官方剩余积分" />
      <button class="btn xs primary" type="submit">标记已签并校准积分</button>
    </form>`).join('')}
  </div>`;
}

function renderCodeBuddy(cb, enabled, compact, lastOp) {
  const { accounts = [], calibration = {} } = cb;
  const [tone, status] = !enabled ? ['muted', '已关闭'] : cb.authenticated ? ['ok', '已登录'] : ['danger', '待登录'];
  const remaining = cb.remainingCredits ?? calibration.estimatedRemaining;
  const anchor = calibration.officialRemaining;
  const pct = anchor > 0 ? remaining / anchor * 100 : 0;
  const freePct = cb.totalCalls ? `${Math.round(100 * (cb.freeCalls || 0) / cb.totalCalls)}%` : '无记录';
  const feedback = lastOp?.op !== 'capture' ? '' : lastOp.deduplicated
    ? `当前登录态与「${lastOp.label}」相同，已刷新快照。如需新增第 ${lastOp.totalAccounts + 1} 个号，请先在终端切换 CodeBuddy 登录后再捕获。`
    : `✓ 已捕获为 ${lastOp.label}（共 ${lastOp.totalAccounts} 个）`;
  return `
    <section class="card cockpit-cb" title="${esc(cb.note)}">
      <div class="card-head">
        <h3 class="card-title">CodeBuddy CLI</h3>
        ${renderCheckin(cb.checkin)}
        <span class="pill ${tone}">${status}</span>
      </div>
      ${renderCheckinPanel(cb.checkin)}
      <div class="cb-slots">
        ${accounts.map(account => {
          const active = cb.activeSlot != null ? cb.activeSlot === account.id : account.active;
          const hint = [account.id, active ? '当前首选' : '切换到此账号', account.coolingDown ? '冷却中' : '',
            account.remainingCredits != null ? `剩 ${account.remainingCredits} 积分` : '未校准'].filter(Boolean).join(' · ');
          const label = esc(account.label || account.id);
          return `<span class="cb-chip${active ? ' is-active' : ''}">
            <button class="btn xs cb-slot${active ? ' is-active' : ''}" data-switch-cb-account="${esc(account.id)}"
              aria-pressed="${Boolean(active)}" title="${esc(hint)}">
              <span>${active ? '✓ ' : ''}${label}${account.accountHint ? ` <span class="muted">${esc(account.accountHint)}</span>` : ''}</span>
            </button>
            <button class="cb-action" data-rename-cb-account="${esc(account.id)}" aria-label="重命名 ${label}" title="重命名">✎</button>
            <button class="cb-action" data-remove-cb-account="${esc(account.id)}" aria-label="删除 ${label}" title="删除账号">×</button>
          </span>`;
        }).join('')}
        <button class="btn xs" id="btnCaptureCb" title="保存当前 CLI 登录，相同登录态仅刷新快照">捕获当前账号</button>
      </div>
      <form id="cbAccountForm" hidden>
        <div class="meter-head">
          <span id="cbRemoveQuestion"></span>
          <input class="input" id="cbLabel" aria-label="新账号名称" placeholder="输入新名称（最多 24 字）" required />
          <button class="btn xs" id="btnConfirmAccount" type="submit"></button>
          <button class="btn xs ghost" id="btnCancelAccount" type="button">取消</button>
        </div>
      </form>
      ${feedback ? `<div role="status" class="cb-feedback${lastOp.deduplicated ? ' refreshed' : ''}">${esc(feedback)}</div>` : ''}
      <div class="meter-row">
        <div class="meter-head">
          ${calibration.calibrated
            ? `<strong class="num" title="校准于 ${esc(new Date(calibration.calibratedAt).toLocaleString('zh-CN'))}">剩余 ${esc(remaining)} 积分 / 锚点 ${esc(anchor)}</strong>`
            : `<span class="muted num">未校准 · 估算消耗 ${esc(cb.estimatedCredits ?? 0)} 积分</span>`}
          <button class="btn xs" id="btnCalibrateCb" title="校准余额">校准余额</button>
        </div>
        ${meter('cb-balance', calibration.calibrated ? pct : 0, pct < 15 ? 'warn' : '')}
      </div>
      <form id="cbCalibrationForm" hidden>
        <div class="meter-head">
          <input class="input num" style="min-width:0;flex:1" id="cbRemaining" type="number" min="0" step="any"
            required aria-label="CodeBuddy 当前真实剩余积分" placeholder="当前真实剩余积分" />
          <button class="btn xs primary" type="submit">确认</button>
          <button class="btn xs ghost" id="btnCancelCb" type="button">取消</button>
        </div>
      </form>
      <div class="meter-head num"><span>今日 ${esc(cb.todayCalls ?? 0)} 次</span><span>免费档占比 ${freePct}</span></div>
      ${compact ? '' : `
        <div class="kv-grid">
          <div><div class="kv-label">累计派单</div><div class="kv-val num">${esc(cb.totalCalls ?? 0)}</div></div>
          <div><div class="kv-label">累计 Token</div><div class="kv-val num">${fmtNum((cb.inputTokens || 0) + (cb.outputTokens || 0))}</div></div>
          <div><div class="kv-label">冷却路线</div><div class="kv-val num">${esc(cb.activeCooldownCount ?? 0)}</div></div>
        </div>
      `}
    </section>`;
}

function renderOfm(ofm, compact) {
  const offline = ofm.gatewayOnline === false;
  const direct = ofm.directKiloAvailable;
  const [tone, label] = ofm.gatewayOnline === true ? ['ok', '网关在线']
    : offline && direct ? ['warn', 'Kilo直连可用']
    : offline || direct === false ? ['danger', '网关离线']
    : ['muted', ofm.statusLabel || '待探测'];
  const total = ofm.confirmedTotal ?? 26;
  const ready = ofm.readyCount ?? 0;
  const pct = total ? ready / total * 100 : 0;
  return `
    <section class="card cockpit-ofm" title="${esc(ofm.statusHint || ofm.statusLabel)}">
      <div class="card-head">
        <h3 class="card-title" title="DSH Our Free Model">DSH OFM</h3>
        <span class="pill ${tone}"><span class="dot ${tone}"></span>${esc(label)}</span>
      </div>
      ${offline && direct ? `<div class="muted">${esc(ofm.gatewayPort ?? 8326)} 网关离线 · ${esc(ofm.availableKiloCount ?? 0)} 条 Kilo 可用</div>` : ''}
      <div class="meter-row">
        <div class="meter-head"><span>${tone === 'muted' ? '白名单快照' : '白名单可用'}</span><strong class="num">${esc(ready)}/${esc(total)}</strong></div>
        ${meter('ofm-ready', pct, pct < 60 ? 'warn' : '')}
      </div>
      ${compact ? '' : `
        <div class="kv-grid">
          <div><div class="kv-label">Kilo / EAC / MM</div><div class="kv-val num">${esc(ofm.kiloConfirmed ?? 0)} / ${esc(ofm.eacConfirmed ?? 0)} / ${esc(ofm.minimaxConfirmed ?? 0)}</div></div>
          <div><div class="kv-label">DSH 请求</div><div class="kv-val num">${esc(ofm.dshStatsRequests ?? 0)} (败 ${esc(ofm.dshStatsFailed ?? 0)})</div></div>
          <div><div class="kv-label">DSH 今日 Token</div><div class="kv-val num">${fmtNum(ofm.dshTodayTokens)}</div></div>
          <div><div class="kv-label">Nagi 派单</div><div class="kv-val num">${esc(ofm.nagiDispatchCalls ?? 0)}</div></div>
        </div>
      `}
    </section>`;
}

export function renderHeaderCockpit(data, {
  compact = false, pulse = false, now = Date.now(), todayLabel,
} = {}) {
  const { quotas = {}, config = {} } = data;
  const masterChannel = String(config.masterChannel || 'antigravity').trim().toLowerCase();
  const masterLabel = cockpitMasterLabel(data);
  todayLabel ??= `今日净省 ${masterLabel} 等效（估算）`;
  const lastLabel = `上次子代理消耗 / 净省${masterLabel}`;
  const eff = {
    weeklyTotalCalls: 0, weeklyFreeCalls: 0, freeSharePct: 0, estimatedCreditsSaved: 0,
    ...data.efficiency,
  };
  const todayNetSaved = eff.netSavedAgTokens ?? eff.todaySavedAgTokens ?? 0;
  const latestRun = eff.latestRunSavings;
  const latestRunNetSaved = latestRun?.netSavedAgTokens ?? latestRun?.savedAgTokens;
  const latestRunCacheTitle = latestRun?.cachedInputTokens > 0
    ? ` title="含缓存 ${fmtNum(latestRun.cachedInputTokens)} tok，已按 10% 折算去水分"`
    : '';
  const roi = renderNetRoi(eff, collectSavings(data, now), masterLabel);
  const agCard = () => renderAntigravity({
    ...quotas.antigravity,
    todaySavedAgTokens: eff.todaySavedAgTokens ?? quotas.antigravity?.todaySavedAgTokens,
    todaySavedAgTurns: eff.todaySavedAgTurns ?? quotas.antigravity?.todaySavedAgTurns,
  }, masterChannel, compact, config.channels?.antigravity?.enabled !== false);
  const stats = compact ? `
      <div class="kpi-mini-strip" id="efficiencyKpiCard">
        <div class="kpi-mini-item">
          <span class="kpi-label">${esc(todayLabel)}</span>
          <strong class="num" style="color:var(--ok)">${fmtNum(todayNetSaved)} tok · ~${esc(eff.todaySavedAgTurns || 0)}轮</strong>
        </div>
        <div class="kpi-mini-item">
          <span class="kpi-label">${latestRun ? esc(lastLabel) : '7日免费分流'}</span>
          <strong class="num truncate"${latestRunCacheTitle}>${latestRun ? `${esc(latestRun.subagentCostLabel)} / ${fmtNum(latestRunNetSaved)}` : `${esc(eff.weeklyFreeCalls)}/${esc(eff.weeklyTotalCalls)} (${esc(eff.freeSharePct)}%)`}</strong>
        </div>
        ${roi}
      </div>
    ` : `
    <div class="kpi-card" id="efficiencyKpiCard">
      <div class="card-head" style="margin-bottom:8px">
        <h3 class="card-title">本周省钱 & 提速战报</h3>
        <span class="muted num">近 7 天 · 免费占比 ${esc(eff.freeSharePct)}%</span>
      </div>
      <div class="kpi-grid">
        <div class="kpi-tile">
          <div class="kpi-label">免费档分流 (7日)</div>
          <div class="kpi-value ok num">${esc(eff.weeklyFreeCalls)} <span class="muted">/ ${esc(eff.weeklyTotalCalls)}</span></div>
        </div>
        <div class="kpi-tile">
          <div class="kpi-label">${esc(todayLabel)}</div>
          <div class="kpi-value ok num">${fmtNum(todayNetSaved)} <span class="muted">tok</span></div>
          <div class="kpi-sub num">~${esc(eff.todaySavedAgTurns || 0)} 轮 · 免费分流替CB省 ~${esc(eff.estimatedCreditsSaved)} 积分</div>
        </div>
        <div class="kpi-tile">
          <div class="kpi-label">${esc(lastLabel)}</div>
          <div class="kpi-value info num" style="font-size:13.5px">${latestRun ? esc(latestRun.subagentCostLabel) : '-'}</div>
          <div class="kpi-sub num"${latestRunCacheTitle}>${latestRun ? `净省 ${esc(masterLabel)} ${fmtNum(latestRunNetSaved)} tok (~${esc(latestRun.savedAgTurns ?? 0)}轮)` : '待产生派单'}</div>
        </div>
        <div class="kpi-tile">
          <div class="kpi-label">首字 / 均耗时</div>
          <div class="kpi-value num" style="font-size:15px">${eff.avgTtftMs != null ? fmtSec(eff.avgTtftMs) : '-'} / ${fmtSec(eff.avgDurationMs)}</div>
          <div class="kpi-sub truncate">${eff.fastestModel ? `最快 ${esc(eff.fastestModel.label)}` : ''}</div>
        </div>
      </div>
      <div class="kpi-grid roi-grid">${roi}</div>
    </div>
    `;
  return `
    <div class="header-cockpit">
      ${stats}
      <div class="grid-3 cockpit-waterlines">
        ${masterChannel === 'codex' ? agCard() : renderCodex(quotas.codex || {}, config.channels?.codex?.enabled !== false, compact, pulse)}
        ${renderCodeBuddy(quotas.codebuddy || {}, config.channels?.codebuddy?.enabled !== false, compact, data.lastCbAccountOp)}
        ${masterChannel === 'dsh' ? agCard() : renderOfm(quotas.ofm || {}, compact)}
      </div>
    </div>`;
}
