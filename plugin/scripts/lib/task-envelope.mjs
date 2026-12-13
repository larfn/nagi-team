import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function createDefaultEnvelopePolicy() {
  return {
    enabled: true,
    mode: 'write-and-complex', // 'always' | 'write-and-complex' | 'off'
    enableFileLocks: true,
  };
}

export function shouldInjectEnvelope(policy, { isWritable = false, explicitFlag = null } = {}) {
  if (explicitFlag === true) return true;
  if (explicitFlag === false) return false;
  const p = { ...createDefaultEnvelopePolicy(), ...(policy || {}) };
  if (!p.enabled || p.mode === 'off') return false;
  if (p.mode === 'always') return true;
  return Boolean(isWritable);
}

const textOnlyNotice = '当前为纯文本模式，没有任何文件或终端工具。严禁调用 Read、Glob、Bash 等工具或输出伪工具调用标签。请直接基于已提供的上下文作答，信息不足时说明缺失内容。';

export function withTextOnlyNotice(prompt) {
  return prompt.startsWith(textOnlyNotice) ? prompt : `${textOnlyNotice}\n\n${prompt}`;
}

export function wrapWithTaskEnvelope(prompt, { allowedFiles = [], isWritable = false } = {}) {
  const raw = String(prompt ?? '');
  if (raw.includes('[Nagi Task Envelope')) {
    return { text: raw, injected: false };
  }
  const scopeNote =
    isWritable && allowedFiles.length > 0
      ? `\n允许修改的文件范围：${allowedFiles.map((f) => path.isAbsolute(f) ? path.basename(f) : f).join('、')}`
      : '';
  const envelope = [
    '',
    '---',
    `[Nagi Task Envelope · 弱验收交付摘要]${scopeNote}`,
    '请在回答末尾附极简三项摘要（便于主 Agent 大致浏览验收）：',
    `1. 修改文件清单：列出实际新增/改动的文件路径${isWritable ? '' : '（只读任务写「无」）'}`,
    '2. 变更摘要：3 条以内说明核心改动或结论',
    '3. 遗留风险：未覆盖边界或需人工注意项（无则写「无」）',
  ].join('\n');
  return { text: `${raw.trimEnd()}\n${envelope}\n`, injected: true };
}

export function snapshotScopedFiles(scope = [], cwd = process.cwd()) {
  const map = new Map();
  for (const item of scope || []) {
    if (!item) continue;
    const abs = path.isAbsolute(item) ? path.resolve(item) : path.resolve(cwd, item);
    const key = path.relative(cwd, abs).replaceAll('\\', '/');
    try {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        map.set(key, 'MISSING');
        continue;
      }
      const buf = fs.readFileSync(abs);
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      map.set(key, `${buf.length}:${sha}`);
    } catch {
      map.set(key, 'UNREADABLE');
    }
  }
  return map;
}

export function diffScopedSnapshots(beforeMap, afterMap) {
  const changed = [];
  for (const [k, sig] of afterMap.entries()) {
    if (!beforeMap.has(k) || beforeMap.get(k) !== sig) changed.push(k);
  }
  for (const k of beforeMap.keys()) {
    if (!afterMap.has(k)) changed.push(k);
  }
  return changed.sort();
}

export function snapshotDirectoryState(rootDir, maxFiles = 1200, excludeDir = null) {
  const map = new Map();
  let truncated = false;
  if (!rootDir || !fs.existsSync(rootDir)) {
    map.truncated = false;
    return map;
  }
  const skip = new Set(['.git', 'node_modules', '__pycache__', '.venv']);

  function walk(dir, depth = 0) {
    if (depth > 6) {
      truncated = true;
      return;
    }
    if (map.size >= maxFiles) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      truncated = true;
      return;
    }
    for (const entry of entries) {
      if (map.size >= maxFiles) {
        truncated = true;
        break;
      }
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (excludeDir && !path.relative(excludeDir, full)) continue;
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          const rel = path.relative(rootDir, full).replaceAll('\\', '/');
          map.set(rel, `${st.size}:${Math.floor(st.mtimeMs)}`);
        } catch {
          truncated = true;
        }
      }
    }
  }
  walk(rootDir);
  map.truncated = truncated;
  return map;
}

export function assessWriteChanges({ beforeScope = null, afterScope = null, beforeDir = null, afterDir = null } = {}) {
  const scopeDiff = beforeScope && afterScope ? diffScopedSnapshots(beforeScope, afterScope) : [];
  const dirDiff = beforeDir && afterDir ? diffDirectorySnapshots(beforeDir, afterDir) : [];
  const touchedFiles = [...new Set([...scopeDiff, ...dirDiff])].sort();
  if (touchedFiles.length > 0) {
    return { status: 'changed', touchedFiles };
  }
  // P1: If workspace directory scan was truncated (even when scope is non-empty, since sandbox allows
  // writing other workspace files), we cannot prove unchanged -> conservatively report 'unknown'.
  const truncated = Boolean(beforeDir?.truncated || afterDir?.truncated);
  if (truncated) {
    return { status: 'unknown', touchedFiles: [] };
  }
  return { status: 'unchanged', touchedFiles: [] };
}

export function diffDirectorySnapshots(beforeMap, afterMap) {
  const touched = [];
  for (const [rel, sig] of afterMap.entries()) {
    if (!beforeMap.has(rel) || beforeMap.get(rel) !== sig) {
      touched.push(rel);
    }
  }
  for (const rel of beforeMap.keys()) {
    if (!afterMap.has(rel)) {
      touched.push(rel);
    }
  }
  return touched.sort();
}

export function extractTouchedFilesFromEnvelope(replyText) {
  const text = String(replyText || '');
  const match = /修改文件清单[：:]\s*([^\n]+(?:\n(?:\s*[-*•]\s+[^\n]+))*)?/i.exec(text);
  if (!match) return [];
  const block = match[0];
  if (/无|none|n\/a/i.test(block) && !/[./\\]/.test(block)) return [];
  const candidates = block.match(/[A-Za-z0-9_.\-/\\]+\.(?:mjs|cjs|js|ts|tsx|jsx|json|md|css|html|py|yml|yaml|ps1|sh|txt|toml)/g) || [];
  return [...new Set(candidates)].slice(0, 20);
}
