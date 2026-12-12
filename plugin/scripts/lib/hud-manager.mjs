import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DEFAULT_RUNTIME_DIR, killProcessTree } from './resilience.mjs';

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function getHudPidPath(runtimeDir = DEFAULT_RUNTIME_DIR) {
  return path.join(runtimeDir, 'hud.pid.json');
}

export function getHudSnapshotPath(runtimeDir = DEFAULT_RUNTIME_DIR) {
  return path.join(runtimeDir, 'hud-snapshot.json');
}

export function getHudStatus(runtimeDir = DEFAULT_RUNTIME_DIR) {
  const supported = process.platform === 'win32';
  const pidPath = getHudPidPath(runtimeDir);
  if (!fs.existsSync(pidPath)) {
    return { supported, running: false, pid: null };
  }
  try {
    const info = JSON.parse(fs.readFileSync(pidPath, 'utf8'));
    if (isPidAlive(info.pid)) {
      return { supported, running: true, pid: info.pid, startedAt: info.startedAt || null };
    }
    fs.rmSync(pidPath, { force: true });
  } catch {
    try { fs.rmSync(pidPath, { force: true }); } catch {}
  }
  return { supported, running: false, pid: null };
}

export function writeHudSnapshot(snapshot, runtimeDir = DEFAULT_RUNTIME_DIR) {
  try {
    const fp = getHudSnapshotPath(runtimeDir);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ ...snapshot, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(tmp, fp);
    } catch {
      fs.copyFileSync(tmp, fp);
      fs.rmSync(tmp, { force: true });
    }
  } catch {
    // Non-fatal HUD telemetry.
  }
}

export function startHud({ pluginRoot, runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  if (process.platform !== 'win32') {
    return { ok: false, running: false, supported: false, reason: '桌面置顶悬浮窗当前仅支持 Windows (WPF)' };
  }
  const cur = getHudStatus(runtimeDir);
  if (cur.running) {
    return { ok: true, running: true, supported: true, pid: cur.pid, alreadyRunning: true };
  }
  const ps1Path = path.join(pluginRoot, 'scripts', 'nagi-hud.ps1');
  if (!fs.existsSync(ps1Path)) {
    return { ok: false, running: false, supported: true, reason: `未找到悬浮窗脚本：${ps1Path}` };
  }
  fs.mkdirSync(runtimeDir, { recursive: true });
  const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const escapedPs1 = ps1Path.replaceAll("'", "''");
  const escapedDir = runtimeDir.replaceAll("'", "''");
  const launchCmd = `$p = Start-Process -FilePath '${psExe}' -WindowStyle Hidden -PassThru -ArgumentList @('-STA','-NoProfile','-ExecutionPolicy','Bypass','-File','${escapedPs1}','-RuntimeDir','${escapedDir}'); Write-Output $p.Id`;
  const res = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', launchCmd], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 6000,
  });
  const launchedPid = Number.parseInt(String(res.stdout || '').trim().split(/\r?\n/).pop() || '', 10);
  if (!Number.isInteger(launchedPid) || launchedPid <= 0) {
    return { ok: false, running: false, supported: true, reason: `悬浮窗启动失败：${(res.stderr || res.stdout || '').trim()}` };
  }
  const pidPath = getHudPidPath(runtimeDir);
  fs.writeFileSync(
    pidPath,
    `${JSON.stringify({ pid: launchedPid, startedAt: new Date().toISOString(), script: ps1Path }, null, 2)}\n`,
    'utf8',
  );
  return { ok: true, running: true, supported: true, pid: launchedPid };
}

export function stopHud(runtimeDir = DEFAULT_RUNTIME_DIR) {
  const pidPath = getHudPidPath(runtimeDir);
  const cur = getHudStatus(runtimeDir);
  if (cur.running && cur.pid) {
    killProcessTree(cur.pid);
  }
  try { fs.rmSync(pidPath, { force: true }); } catch {}
  return { ok: true, running: false, supported: process.platform === 'win32', pid: null };
}

export function toggleHud({ enabled, pluginRoot, runtimeDir = DEFAULT_RUNTIME_DIR } = {}) {
  const cur = getHudStatus(runtimeDir);
  const target = typeof enabled === 'boolean' ? enabled : !cur.running;
  return target ? startHud({ pluginRoot, runtimeDir }) : stopHud(runtimeDir);
}
