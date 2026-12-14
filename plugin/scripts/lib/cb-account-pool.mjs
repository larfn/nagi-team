import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_RUNTIME_DIR, getRouteCooldown, loadHealth, withJsonFileLock } from './resilience.mjs';
import { DEFAULT_USAGE_LEDGER_PATH, computeCalibratedCodeBuddyBalance, loadUsageLedger } from './config-store.mjs';

export function validateAccountSlot(slotId) {
  if (typeof slotId !== 'string' || !/^[A-Za-z0-9_-]{1,24}$/.test(slotId) ||
      ['__proto__', 'prototype', 'constructor'].includes(slotId) || /^(con|prn|aux|nul|com\d|lpt\d)$/i.test(slotId)) {
    throw new Error('无效的 CodeBuddy 槽位 slotId');
  }
  return slotId;
}

function realDirectory(dir) {
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('CodeBuddy 账号目录必须为真实目录');
  return true;
}

export function detectCodeBuddyAuthDir(homeDir = os.homedir()) {
  const dir = path.resolve(homeDir, '.codebuddy');
  return realDirectory(dir) ? dir : null;
}

// CodeBuddy stores login data in local_storage/entry_*.info on Windows.
// Never traverse project histories, plugins, caches, symlinks or temporary files.
const authFile = /^\.?(?:auth|oauth|credentials?|tokens?|login|account|session|config|settings|user|profile|state|cookies?)(?:[-_.][a-z0-9_.-]+)?$/i;
const coreAuthFile = /^\.?(?:auth|oauth|credentials?|tokens?|login|account|session|cookies?|entry_[^/\\]+\.info)(?:[-_.][a-z0-9_.-]+)?$/i;
const authDirs = /^(?:auth|credentials?|local_storage|tokens?)$/i;
const SENSITIVE_CB_ENV_RE = /^(?:CODEBUDDY|TENCENT_CODEBUDDY)_(?:TOKEN|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|COOKIE|SESSION|ACCOUNT)$/i;

function identityFromJson(bytes, userState) {
  let data;
  try {
    data = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null; // Some .info files are opaque. Never fall back to raw text.
  }
  for (const root of [data, data?.data]) {
    for (const user of [root?.user, root?.userInfo, root?.profile, root?.account, root]) {
      // A top-level auth/session id can rotate with the token.
      const raw = user?.userId ?? user?.user_id ?? user?.uid ?? user?.uin ?? user?.accountId ??
        user?.account_id ?? user?.openId ?? user?.openid ?? (userState || user !== root ? user?.id : null);
      if (typeof raw !== 'string' && !Number.isSafeInteger(raw)) continue;
      const id = String(raw).trim();
      if (!/^[a-z0-9_.:@-]{1,128}$/i.test(id)) continue;
      return {
        identityHash: createHash('sha256').update('codebuddy\0' + id).digest('hex'),
        accountHint: id.length >= 5 ? '尾号 ' + id.slice(-4) : null,
      };
    }
  }
  return null;
}

function copyAuthFiles(source, target, { fingerprint = false } = {}) {
  let count = 0;
  let bytes = 0;
  let hasCoreAuth = false;
  const hash = fingerprint ? createHash('sha256') : null;
  let identity = null;
  function copyDir(from, nested) {
    const entries = fs.readdirSync(from, { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const src = path.join(from, entry.name);
      if (!nested && entry.isDirectory() && authDirs.test(entry.name)) {
        copyDir(src, true);
        continue;
      }
      if (!entry.isFile() || /\.(?:tmp|log|bak|lock)$/i.test(entry.name)) continue;
      const isNestedAuth = nested && /\.(?:info|json|token|key|dat)$/i.test(entry.name);
      if (!authFile.test(entry.name) && !isNestedAuth) continue;
      const stat = fs.lstatSync(src);
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size) continue;
      if (bytes + stat.size > 16 * 1024 * 1024 || count >= 512) throw new Error('CodeBuddy 认证快照过大，已停止复制');
      const content = fs.readFileSync(src);
      if (!content.length) continue;
      bytes += content.length;
      count++;
      const relative = path.relative(source, src);
      // Retain named credential directories, but ignore unrelated local_storage metadata for identity.
      const core = coreAuthFile.test(entry.name) || (isNestedAuth && !/^local_storage$/i.test(path.basename(from)));
      if (core) {
        hasCoreAuth = true;
        // Frame path and length so different sets of files cannot hash as one concatenation.
        hash?.update(relative.split(path.sep).join('/') + '\0' + content.length + '\0').update(content);
      }
      const userState = /^user-state\.json$/i.test(entry.name);
      if (fingerprint && (userState || (core && !identity))) {
        identity = identityFromJson(content, userState) ?? identity;
      }
      if (target) {
        const dst = path.join(target, relative);
        fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
        fs.writeFileSync(dst, content, { flag: 'wx', mode: 0o600 });
      }
    }
  }
  copyDir(source, false);
  if (!count || !hasCoreAuth) throw new Error('未找到有效的 CodeBuddy 登录认证凭据，请先登录');
  return { filesCount: count, authFingerprint: hash?.digest('hex'), identityHash: identity?.identityHash ?? null, accountHint: identity?.accountHint ?? null };
}

function poolPath(runtimeDir) {
  const root = path.resolve(runtimeDir, 'cb-accounts');
  realDirectory(root);
  return path.join(root, 'pool.json');
}

function validateSnapshotDir(snapshotDir) {
  if (snapshotDir !== undefined && (typeof snapshotDir !== 'string' || !/^v-\d+-[a-f0-9]{8}$/.test(snapshotDir))) {
    throw new Error('CodeBuddy 认证快照目录 snapshotDir 无效');
  }
}

function readPool(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { activeSlot: null, slots: {} };
  if (!stat.isFile()) throw new Error('CodeBuddy pool.json 必须为普通文件');
  const pool = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!pool?.slots || typeof pool.slots !== 'object' || Array.isArray(pool.slots) ||
      Object.entries(pool.slots).some(([id, entry]) => validateAccountSlot(id) !== entry?.id) ||
      (Object.keys(pool.slots).length && !Object.hasOwn(pool.slots, pool.activeSlot))) {
    throw new Error('CodeBuddy pool.json 格式异常');
  }
  for (const slot of Object.values(pool.slots)) validateSnapshotDir(slot.snapshotDir);
  return pool;
}

function writePrivateJson(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function requireSlot(pool, slotId) {
  if (!Object.hasOwn(pool.slots, slotId)) throw new Error('未托管 CodeBuddy 槽位 ' + slotId);
  return pool.slots[slotId];
}

function cleanLabel(label) {
  if (typeof label !== 'string') throw new Error('label 必须是字符串');
  return Array.from(label.replace(/\p{Cc}/gu, '').trim()).slice(0, 24).join('').trimEnd();
}

// Upgrade legacy fingerprints from immutable snapshots only, never the mutable CLI profile.
function findAccount(root, pool, snapshot) {
  let fallback = null;
  for (const slot of Object.values(pool.slots)) {
    if (!Object.hasOwn(slot, 'identityHash') || !slot.authFingerprint) {
      const dir = path.join(root, slot.id);
      const saved = slot.snapshotDir ? path.join(dir, slot.snapshotDir) : dir;
      try {
        if (realDirectory(dir) && realDirectory(saved)) {
          const legacy = copyAuthFiles(saved, null, { fingerprint: true });
          slot.identityHash ??= legacy.identityHash;
          slot.authFingerprint ??= legacy.authFingerprint;
        }
      } catch { /* Missing snapshots can still match a stored fingerprint. */ }
    }
    if (snapshot.identityHash && slot.identityHash) {
      if (slot.identityHash === snapshot.identityHash) return slot;
    } else if (slot.authFingerprint === snapshot.authFingerprint) {
      fallback ??= slot;
    }
  }
  return fallback;
}

export function captureAccount(slotId, { label, homeDir = process.env.USERPROFILE || os.homedir(), runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  validateAccountSlot(slotId);
  if (label !== undefined) label = cleanLabel(label);
  const sourceDir = detectCodeBuddyAuthDir(homeDir);
  if (!sourceDir) throw new Error('未找到 .codebuddy 目录，请先登录');
  const file = poolPath(runtimeDir);
  const root = path.dirname(file);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  return withJsonFileLock(file, () => {
    const pool = readPool(file);
    const stage = fs.mkdtempSync(path.join(root, '.capture-'));
    try {
      const snapshot = copyAuthFiles(sourceDir, stage, { fingerprint: true });
      const requested = Object.hasOwn(pool.slots, slotId) ? pool.slots[slotId] : null;
      const matched = findAccount(root, pool, snapshot);
      if (matched && !snapshot.identityHash && matched.identityHash) {
        snapshot.identityHash = matched.identityHash;
        snapshot.accountHint = matched.accountHint;
      }
      const previous = matched || requested;
      const deduplicated = Boolean(matched);
      const id = previous?.id ?? slotId;
      const dir = path.join(root, id);
      const existing = realDirectory(dir);
      if (existing && !previous) throw new Error('slotId 与已有目录冲突');
      // Keep prior versions intact for in-flight CLIs.
      const snapshotVersion = `v-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const versionDir = path.join(dir, snapshotVersion);
      if (!existing) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.renameSync(stage, versionDir);
      const slot = {
        id,
        label: matched?.label || label || previous?.label || id,
        capturedAt: new Date().toISOString(),
        sourceDir,
        ...snapshot,
        snapshotDir: snapshotVersion,
        lastUsedAt: previous?.lastUsedAt ?? null,
      };
      pool.slots[id] = slot;
      pool.activeSlot ??= id;
      try {
        writePrivateJson(file, pool);
      } catch (error) {
        fs.rmSync(versionDir, { recursive: true, force: true });
        throw error;
      }
      // Best-effort deferred pruning of older versioned snapshots (>30 min old) & legacy top-level files.
      const pruneCutoffMs = Date.now() - 30 * 60 * 1000;
      try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (ent.name === snapshotVersion) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory() && ent.name.startsWith('v-')) {
            try {
              const st = fs.statSync(full);
              if (st.mtimeMs < pruneCutoffMs) fs.rmSync(full, { recursive: true, force: true });
            } catch {}
          }
        }
      } catch {}
      return { ...slot, deduplicated, updatedExisting: Boolean(previous), matchedSlotId: deduplicated ? id : null };
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  });
}

export function listAccounts({ runtimeDir = DEFAULT_RUNTIME_DIR, health, ledger } = {}) {
  const pool = readPool(poolPath(runtimeDir));
  const slots = Object.values(pool.slots);
  if (!slots.length) return [];
  health ??= loadHealth(path.join(runtimeDir, 'health-state.json'));
  ledger ??= loadUsageLedger(runtimeDir === DEFAULT_RUNTIME_DIR ? DEFAULT_USAGE_LEDGER_PATH : path.join(runtimeDir, 'usage-ledger.json'));
  return slots.map(({ id, label, capturedAt, filesCount, lastUsedAt, accountHint, authFingerprint }) => {
    const cooldown = getRouteCooldown(health, 'codebuddy:' + id);
    const calibration = computeCalibratedCodeBuddyBalance(ledger, { slotId: id });
    return {
      id, label, capturedAt, filesCount, lastUsedAt, active: id === pool.activeSlot,
      accountHint: accountHint ?? null, authFingerprintShort: authFingerprint?.slice(0, 8) ?? null,
      cooldown, coolingDown: cooldown.coolingDown,
      calibration, remainingCredits: calibration.estimatedRemaining ?? null,
    };
  });
}

export function renameAccount(slotId, newLabel, { runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  validateAccountSlot(slotId);
  const label = cleanLabel(newLabel);
  if (!label) throw new Error('CodeBuddy 账号名称不能为空');
  const file = poolPath(runtimeDir);
  return withJsonFileLock(file, () => {
    const pool = readPool(file);
    const slot = requireSlot(pool, slotId);
    slot.label = label;
    writePrivateJson(file, pool);
    return { id: slotId, label };
  });
}

// Hold each state lock until pool.json commits so a failed delete can restore its entries.
function clearSlotState(runtimeDir, slotId, commit) {
  const ledger = runtimeDir === DEFAULT_RUNTIME_DIR ? DEFAULT_USAGE_LEDGER_PATH : path.join(runtimeDir, 'usage-ledger.json');
  const entries = [
    [path.join(runtimeDir, 'cb-checkin-state.json'), 'slots', slotId],
    [path.join(runtimeDir, 'health-state.json'), 'routes', 'codebuddy:' + slotId],
    [ledger, 'cbCalibration', slotId],
  ];
  function update(index) {
    if (index === entries.length) return commit();
    const [file, bucket, key] = entries[index];
    return withJsonFileLock(file, () => {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return update(index + 1);
      if (!stat.isFile()) throw new Error('账号关联状态必须为普通文件');
      const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      const items = data[bucket];
      if (!items || !Object.hasOwn(items, key)) return update(index + 1);
      const previous = items[key];
      delete items[key];
      writePrivateJson(file, data);
      try {
        return update(index + 1);
      } catch (error) {
        items[key] = previous;
        writePrivateJson(file, data);
        throw error;
      }
    });
  }
  return update(0);
}

export function removeAccount(slotId, { runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  validateAccountSlot(slotId);
  const file = poolPath(runtimeDir);
  return withJsonFileLock(file, () => {
    const pool = readPool(file);
    requireSlot(pool, slotId);
    const root = path.dirname(file);
    const dir = path.resolve(root, slotId);
    const exists = realDirectory(dir);
    if (exists && path.dirname(fs.realpathSync(dir)) !== fs.realpathSync(root)) {
      throw new Error('CodeBuddy 槽位目录超出账号池范围');
    }
    delete pool.slots[slotId];
    const remaining = Object.keys(pool.slots);
    if (pool.activeSlot === slotId) pool.activeSlot = remaining[0] ?? null;
    // Detach before committing so a failed pool write can restore the intact profile.
    const detached = path.join(root, '.remove-' + randomUUID());
    if (exists) fs.renameSync(dir, detached);
    try {
      clearSlotState(runtimeDir, slotId, () => writePrivateJson(file, pool));
    } catch (error) {
      if (exists) fs.renameSync(detached, dir);
      throw error;
    }
    if (exists) fs.rmSync(detached, { recursive: true, force: true, maxRetries: 3 });
    return { removedSlotId: slotId, activeSlot: pool.activeSlot, remainingCount: remaining.length };
  });
}

export function setActiveAccount(slotId, { runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  validateAccountSlot(slotId);
  const file = poolPath(runtimeDir);
  return withJsonFileLock(file, () => {
    const pool = readPool(file);
    const slot = requireSlot(pool, slotId);
    pool.activeSlot = slotId;
    writePrivateJson(file, pool);
    return slot;
  });
}

// P2-06: Atomic single-lock slot cycling for HUD/CLI quick switch without cross-process races.
export function cycleActiveAccount({ runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  const file = poolPath(runtimeDir);
  return withJsonFileLock(file, () => {
    const pool = readPool(file);
    const ids = Object.keys(pool.slots).sort();
    if (ids.length === 0) throw new Error('尚未托管任何 CodeBuddy 账号槽位');
    const curIdx = ids.indexOf(pool.activeSlot);
    const nextId = ids[(curIdx + 1) % ids.length];
    pool.activeSlot = nextId;
    writePrivateJson(file, pool);
    return pool.slots[nextId];
  });
}

// P1-04: Explicit slot > healthy user-selected activeSlot > highest calibrated balance > LRU > lexicographical ID.
export function selectBestAccount({ runtimeDir, health, ledger, preferredSlot, excludeSlots = [] } = {}) {
  if (preferredSlot !== undefined) validateAccountSlot(preferredSlot);
  const eligible = listAccounts({ runtimeDir, health, ledger })
    .filter((slot) => !slot.coolingDown && !excludeSlots.includes(slot.id));
  return eligible.sort((a, b) =>
    Number(b.id === preferredSlot) - Number(a.id === preferredSlot) ||
    Number(b.active) - Number(a.active) ||
    (b.remainingCredits ?? -1) - (a.remainingCredits ?? -1) ||
    (Date.parse(a.lastUsedAt) || 0) - (Date.parse(b.lastUsedAt) || 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )[0] ?? null;
}

export function prepareIsolatedAccountEnv(slotId, {
  runtimeDir = DEFAULT_RUNTIME_DIR, baseHomeDir = process.env.USERPROFILE || os.homedir(), env = process.env,
} = {}) {
  validateAccountSlot(slotId);
  const file = poolPath(runtimeDir);
  return withJsonFileLock(file, () => {
    const pool = readPool(file);
    const slot = requireSlot(pool, slotId);
    const slotRoot = path.join(path.dirname(file), slotId);
    validateSnapshotDir(slot.snapshotDir);
    if (!realDirectory(slotRoot)) throw new Error('CodeBuddy 账号目录不存在');
    const snapBase = slot.snapshotDir ? path.join(slotRoot, slot.snapshotDir) : slotRoot;
    if (!realDirectory(snapBase)) throw new Error('CodeBuddy 认证快照不存在');
    const profileDir = path.join(snapBase, '.profile');
    // Seed only once per immutable snapshot version.
    if (!realDirectory(profileDir)) {
      const stage = fs.mkdtempSync(path.join(snapBase, '.profile-'));
      try {
        copyAuthFiles(snapBase, path.join(stage, '.codebuddy'));
        const cli = path.resolve(baseHomeDir, '.agents/nagi-team-runtime/codebuddy');
        if (fs.existsSync(cli)) {
          const link = path.join(stage, '.agents/nagi-team-runtime/codebuddy');
          fs.mkdirSync(path.dirname(link), { recursive: true });
          fs.symlinkSync(cli, link, process.platform === 'win32' ? 'junction' : 'dir');
        }
        fs.renameSync(stage, profileDir);
      } finally {
        fs.rmSync(stage, { recursive: true, force: true });
      }
    }
    if (!detectCodeBuddyAuthDir(profileDir)) throw new Error('CodeBuddy 隔离登录态不存在');
    slot.lastUsedAt = new Date().toISOString();
    writePrivateJson(file, pool);
    // P1-06: Strip inherited CodeBuddy identity env vars before isolating profile directories.
    const cleanedEnv = {};
    for (const [k, v] of Object.entries(env || {})) {
      if (!SENSITIVE_CB_ENV_RE.test(k)) cleanedEnv[k] = v;
    }
    const isolated = { ...cleanedEnv, USERPROFILE: profileDir, HOME: profileDir };
    if (process.platform === 'win32') {
      isolated.APPDATA = path.join(profileDir, 'AppData/Roaming');
      isolated.LOCALAPPDATA = path.join(profileDir, 'AppData/Local');
    }
    return { env: isolated, slotId, profileDir, snapshotDir: slot.snapshotDir || null };
  });
}
