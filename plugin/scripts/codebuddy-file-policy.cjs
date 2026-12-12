const fs = require('node:fs');
const path = require('node:path');

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function isFileWithin(root, target) {
  if (target === root || !isWithin(root, target)) return false;
  const components = path.relative(root, target).split(path.sep);
  if (components.some((part) => /[:*?<>|"\x00-\x1f]|[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) return false;

  // For a new file, resolve the closest existing parent to catch junction escapes.
  for (let probe = target; ; probe = path.dirname(probe)) {
    let entry;
    try {
      entry = fs.lstatSync(probe);
    } catch (error) {
      if (error.code === 'ENOENT' && probe !== root) continue;
      return false;
    }
    const physical = fs.realpathSync.native(probe);
    if (!isWithin(root, physical)) return false;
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
