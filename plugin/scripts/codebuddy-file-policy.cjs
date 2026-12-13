const fs = require('node:fs');
const path = require('node:path');

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

// Match each normalized component, including credential directories and nested repos.
function isSensitivePath(parts) {
  return parts.some((part, i) =>
    /^(?:\.env(?:\..*)?|auth\.json|credentials.*|\.netrc|\.npmrc|\.pypirc|\.ssh|\.aws|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)|api-key|.*\.(?:pem|key|p12|pfx))$/i.test(part) ||
    (/^\.git$/i.test(part) && /^config(?:\.worktree)?$/i.test(parts[i + 1])));
}

function isFileWithin(root, target, { existing = false, direct = false } = {}) {
  if (target === root || !isWithin(root, target)) return false;
  const components = path.relative(root, target).split(path.sep);
  if (components.some((part) => /[:*?<>|"\x00-\x1f]|[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return false;
  if (direct && components.some((part) => /^(?:con(?:in\$|out\$)?|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(part))) return false;

  // For a new file, resolve the closest existing parent to catch junction escapes.
  for (let probe = target; ; probe = path.dirname(probe)) {
    let entry;
    try {
      entry = fs.lstatSync(probe);
    } catch (error) {
      if (!existing && error.code === 'ENOENT' && probe !== root) continue;
      return false;
    }
    const physical = fs.realpathSync.native(probe);
    if (!isWithin(root, physical)) return false;
    // A junction can also point to a different directory *inside* the workspace,
    // bypassing a narrower lexical allow-list (including an exact file scope).
    if (direct && path.relative(probe, physical)) return false;
    if (probe !== target) return fs.statSync(physical).isDirectory();
    return Boolean(entry.isFile() && entry.nlink === 1);
  }
}

function isAllowed(event) {
  const workspace = fs.realpathSync.native(process.env.NAGI_CODEBUDDY_WORKSPACE);
  if (path.relative(workspace, fs.realpathSync.native(event.cwd))) return false;
  const file = event.tool_input?.file_path;
  if (typeof file !== 'string' || !file) return false;
  const target = path.resolve(workspace, file);
  if (process.env.NAGI_CODEBUDDY_POLICY_MODE === 'workspace-rw') {
    const read = event.tool_name === 'Read';
    if (!read && !['Write', 'Edit'].includes(event.tool_name)) return false;
    if (!isFileWithin(workspace, target, { existing: read, direct: true })) return false;
    const parts = path.relative(workspace, target).split(path.sep);
    if (read) return !isSensitivePath(parts);
    if (parts.some((part) => /^(?:\.git|node_modules)$/i.test(part))) return false;
    const scopes = JSON.parse(process.env.NAGI_CODEBUDDY_ALLOW_SCOPES);
    if (!Array.isArray(scopes)) return false;
    return scopes.length === 0 || scopes.some((scope) => {
      if (typeof scope !== 'string' || !scope.trim()) return false;
      const root = path.resolve(workspace, scope);
      if (!isWithin(workspace, root) || !isWithin(root, target)) return false;
      if (!path.relative(root, target)) return !/[\\/]$/.test(scope);
      // Missing files are exact grants. A trailing slash declares a new directory.
      return /[\\/]$/.test(scope) || fs.statSync(root, { throwIfNoEntry: false })?.isDirectory();
    });
  }
  const directories = event.tool_name === 'Read' ? ['input', 'output'] :
    ['Write', 'Edit'].includes(event.tool_name) ? ['output'] : [];
  return directories.some((directory) => {
    const root = path.join(workspace, directory);
    return fs.lstatSync(root).isDirectory() && isFileWithin(root, target);
  });
}

let allowed = false;
try {
  allowed = isAllowed(JSON.parse(fs.readFileSync(0, 'utf8')));
} catch {
  // Missing workspace metadata, invalid input, and filesystem errors fail closed.
}
process.stdout.write(JSON.stringify({ hookSpecificOutput: {
  hookEventName: 'PreToolUse',
  permissionDecision: allowed ? 'allow' : 'deny',
  permissionDecisionReason: allowed ? 'Nagi Team 任务目录文件规则' : 'Nagi Team 拒绝任务目录范围外或未受信的文件操作',
} }));
