import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { discardResponse, readBoundedText } from './bounded-response.mjs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_RUNTIME_DIR, withJsonFileLock } from './resilience.mjs';
import { listAccounts, validateAccountSlot } from './cb-account-pool.mjs';

const consoleUrl = 'https://www.codebuddy.cn/profile/plans-usage';
const localDate = (now = new Date()) => [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'),
  String(now.getDate()).padStart(2, '0')].join('-');
const statePath = dir => path.join(dir, 'cb-checkin-state.json');
const validPoints = n => Number.isFinite(n) && n >= 0;

function accounts(runtimeDir) {
  const pool = listAccounts({ runtimeDir });
  return pool.length ? pool : [{ id: 'default', label: '默认主账号' }];
}

function readState(runtimeDir, date) {
  try {
    const state = JSON.parse(fs.readFileSync(statePath(runtimeDir), 'utf8'));
    if (state.date === date && state.slots && typeof state.slots === 'object' && !Array.isArray(state.slots)) return state;
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error('无法读取 CodeBuddy 签到记录，请检查 cb-checkin-state.json');
  }
  return { date, slots: {} };
}

function saveSlot(runtimeDir, date, slotId, result) {
  const file = statePath(runtimeDir);
  return withJsonFileLock(file, () => {
    if (date !== localDate()) {
      if (result.mode === 'manual') throw new Error('日期已切换，请刷新签到状态');
      return false;
    }
    const state = readState(runtimeDir, date);
    // Do not overwrite a manual confirmation made while an API request was in flight.
    if (state.slots[slotId]?.ok && (!result.ok || result.mode !== 'manual')) return;
    state.slots[slotId] = { ...result, checkedAt: new Date().toISOString() };
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
      return true;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
}

export function getCheckinStatus({ runtimeDir = DEFAULT_RUNTIME_DIR, date = localDate() } = {}) {
  if (date instanceof Date) date = localDate(date);
  const state = readState(runtimeDir, date);
  const slots = accounts(runtimeDir).map(({ id, label }) => {
    const item = state.slots[id];
    return {
      slotId: id, label, ok: item?.ok === true, mode: item?.mode ?? 'pending',
      signed: item?.signed === true || item?.ok === true,
      stage: item?.stage ?? (item?.ok ? 'claimed' : 'pending'),
      verification: item?.verification === true || (item?.stage == null && item?.mode === 'api' && item?.needsManual === true),
      alreadySigned: item?.alreadySigned === true, pointsGained: item?.pointsGained ?? 0,
      checkedAt: item?.checkedAt ?? null, message: item?.message ?? '今日未签', needsManual: item?.needsManual === true,
    };
  });
  const signedCount = slots.filter(s => s.ok).length;
  return { date, totalSlots: slots.length, signedCount, allSigned: signedCount === slots.length,
    needsManual: slots.some(s => s.needsManual), consoleUrl, slots };
}

export function markSlotCheckedIn(slotId, {
  runtimeDir = DEFAULT_RUNTIME_DIR, expectedDate = localDate(), pointsGained = 0, mode = 'manual', message = '已手动完成签到',
} = {}) {
  validateAccountSlot(slotId);
  if (!accounts(runtimeDir).some(account => account.id === slotId)) throw new Error('未找到对应的 CodeBuddy 槽位');
  if (!validPoints(pointsGained)) throw new Error('pointsGained 必须是非负有限数字');
  if (expectedDate !== localDate()) throw new Error('日期已切换，请刷新签到状态');
  saveSlot(runtimeDir, expectedDate, slotId, { ok: true, signed: true, stage: 'claimed', mode,
    alreadySigned: false, pointsGained, message, needsManual: false });
  return getCheckinStatus({ runtimeDir });
}

function readEndpoints(file) {
  try {
    const { checkinUrl, claimUrl } = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    for (const value of [checkinUrl, ...(claimUrl == null ? [] : [claimUrl])]) {
      if (typeof value !== 'string') return null;
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
    }
    return { checkinUrl, claimUrl };
  } catch {
    return null;
  }
}

// The configured service must resolve slotId to the correct session. Never forward CLI snapshots or cookies.
async function post(url, slotId, fetchImpl, claiming = false) {
  const signal = AbortSignal.timeout(15000);
  const response = await fetchImpl(url, {
    method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slotId }), signal,
  });
  if (response.status === 401 || response.status === 403) {
    await discardResponse(response);
    return { verify: true };
  }
  const challenge = /captcha|verify|verification|验证码|人机验证|安全验证|风控/i;
  const body = await readBoundedText(response, signal);
  let data;
  try { data = JSON.parse(body); }
  catch {
    if (challenge.test(body)) return { verify: true };
    throw new Error('响应格式无效');
  }
  const signals = JSON.stringify(data, (key, v) => v === false || v === null ? undefined : v);
  const layers = data?.data === undefined ? [data] : [data, data.data];
  const codes = ['code', 'errno', 'errcode'];
  if (challenge.test(signals) || layers.some(row => codes.some(k => [401, 403].includes(Number(row?.[k]))))) {
    return { verify: true };
  }
  if (!response.ok || layers.some(row => !row || typeof row !== 'object' || Array.isArray(row) ||
      row.error || row.ok === false || row.success === false ||
      codes.some(k => Object.hasOwn(row, k) && row[k] !== 0 && row[k] !== '0'))) {
    throw new Error('未确认成功');
  }
  const result = layers.at(-1);
  const alreadySigned = !claiming && result.alreadySigned === true;
  const success = layers.some(row => row.ok === true || row.success === true ||
    codes.some(k => row[k] === 0 || row[k] === '0'));
  if (!success && !alreadySigned) throw new Error('未确认成功');
  const points = result.pointsGained ?? result.points;
  return { alreadySigned, pointsGained: validPoints(points) ? points : 0 };
}

function openConsole() {
  // Only the fixed official page may be launched, never a URL from a response or an endpoint file.
  const [cmd, ...args] = process.platform === 'win32'
    ? [path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'rundll32.exe'), 'url.dll,FileProtocolHandler', consoleUrl]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', consoleUrl];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {}); // The panel also provides the address for manual opening.
  child.unref();
}

const running = new Map();
export async function runCheckinAll({
  runtimeDir = DEFAULT_RUNTIME_DIR, openBrowser = false,
  endpointsConfigPath = path.join(runtimeDir, 'cb-checkin-endpoints.json'),
  fetchImpl = fetch, delayRangeMs = [1500, 3500],
} = {}) {
  const dir = path.resolve(runtimeDir);
  if (!running.has(dir)) {
    running.set(dir, runBatch(dir, readEndpoints(endpointsConfigPath), fetchImpl, delayRangeMs)
      .finally(() => running.delete(dir)));
  }
  const status = await running.get(dir);
  if (openBrowser && status.needsManual) openConsole();
  return status;
}

async function runBatch(runtimeDir, endpoints, fetchImpl, [min, max]) {
  const { date, slots } = getCheckinStatus({ runtimeDir });
  let attempted = false;
  let verification = slots.some(s => !s.ok && s.verification);
  for (const slot of slots) {
    const { slotId } = slot;
    if (slot.ok || slot.verification) continue;
    if (endpoints && !verification && attempted) await delay(min + Math.floor(Math.random() * (max - min + 1)));
    if (date !== localDate()) break;
    const current = readState(runtimeDir, date).slots[slotId];
    if (current?.ok) continue;
    const result = {
      ok: false, mode: endpoints ? 'api' : 'manual', signed: current?.signed === true,
      stage: 'needs_manual', alreadySigned: current?.alreadySigned === true, pointsGained: current?.pointsGained ?? 0,
      message: '请在控制台完成签到并确认余额', needsManual: true,
    };
    if (endpoints && !verification) {
      attempted = true;
      if (!result.signed) {
        let sign;
        try { sign = await post(endpoints.checkinUrl, slotId, fetchImpl); }
        catch { result.message = '接口未确认成功，请手动核对签到与奖励'; }
        if (date !== localDate()) break;
        verification = sign?.verify === true;
        if (sign && !verification) {
          Object.assign(result, sign, { signed: true, stage: 'signed', needsManual: false,
            ok: !endpoints.claimUrl, message: endpoints.claimUrl ? '已签到，待领奖' : sign.alreadySigned ? '今日已签到' : '签到成功' });
          if (!saveSlot(runtimeDir, date, slotId, result) || result.ok) continue;
        }
      }
      if (result.signed && endpoints.claimUrl && !verification) {
        if (date !== localDate()) break;
        if (readState(runtimeDir, date).slots[slotId]?.ok) continue;
        try {
          const claim = await post(endpoints.claimUrl, slotId, fetchImpl, true);
          verification = claim.verify === true;
          if (!verification) {
            Object.assign(result, { ok: true, stage: 'claimed', needsManual: false,
              pointsGained: result.pointsGained + claim.pointsGained, message: '已签到并领奖' });
          }
        } catch {
          Object.assign(result, { stage: 'signed', needsManual: true, message: '已签到，领奖未确认，请核对或重试领奖' });
        }
      }
    }
    if (date !== localDate()) break;
    if (verification) {
      Object.assign(result, { mode: 'api', verification: true, stage: 'needs_manual', needsManual: true,
        message: '需要人工验证，已暂停静默请求' });
    }
    saveSlot(runtimeDir, date, slotId, result);
  }
  return getCheckinStatus({ runtimeDir });
}
