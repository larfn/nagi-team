import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PLUGIN_DIR = path.join(WORKSPACE_ROOT, 'plugin');

// P1-14: Strict publish allowlist — prevents accidental inclusion of .env, keys, caches, or scratch artifacts.
const ALLOWLIST_EXACT_FILES = new Set([
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'UPSTREAM.md',
  'rules/AGENTS.md',
  'mcp/server.mjs',
  'mcp/build-ui.mjs',
  'mcp/package.json',
  'mcp/package-lock.json',
  'mcp/ui/dist/app.html',
]);

const ALLOWLIST_PREFIXES = [
  { prefix: 'mcp/ui-src/', exts: new Set(['.js', '.css', '.html']) },
  { prefix: 'scripts/', exts: new Set(['.mjs', '.cjs', '.ps1']) },
  { prefix: 'skills/', exts: new Set(['.md', '.yaml', '.yml']) },
];

function isAllowedPluginFile(relPath) {
  if (ALLOWLIST_EXACT_FILES.has(relPath)) return true;
  const ext = path.extname(relPath).toLowerCase();
  for (const rule of ALLOWLIST_PREFIXES) {
    if (relPath.startsWith(rule.prefix) && rule.exts.has(ext)) {
      return true;
    }
  }
  return false;
}

function runChecked(cmd, args, { cwd = WORKSPACE_ROOT, label = cmd, env = process.env } = {}) {
  console.log(`\n==> [${label}] ${cmd} ${args.join(' ')}`);
  const res = spawnSync(cmd, args, {
    cwd,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`[${label}] 失败，退出码 ${res.status}`);
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function walkAllFiles(dir, baseDir = dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      out.push(...walkAllFiles(full, baseDir));
    } else if (entry.isFile()) {
      out.push({
        full,
        rel: path.relative(baseDir, full).replace(/\\/g, '/'),
      });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function collectAllowlistedPluginFiles(pluginDir) {
  return walkAllFiles(pluginDir, pluginDir).filter((f) => isAllowedPluginFile(f.rel));
}

function copyAllowlistedPluginDir(pluginDir, dstDir) {
  const files = collectAllowlistedPluginFiles(pluginDir);
  for (const f of files) {
    const target = path.join(dstDir, f.rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(f.full, target);
  }
  return files.length;
}

function syncVersionEverywhere(pluginDir, version) {
  const replaceInFile = (filePath, pattern, replacement) => {
    if (!fs.existsSync(filePath)) return;
    const before = fs.readFileSync(filePath, 'utf8');
    const after = before.replace(pattern, replacement);
    if (after !== before) {
      fs.writeFileSync(filePath, after, 'utf8');
      console.log(`  [version-sync] updated ${filePath} -> ${version}`);
    }
  };

  replaceInFile(path.join(pluginDir, 'plugin.json'), /"version"\s*:\s*"[^"]+"/, `"version": "${version}"`);
  replaceInFile(path.join(pluginDir, 'mcp', 'package.json'), /"version"\s*:\s*"[^"]+"/, `"version": "${version}"`);
  const lockPath = path.join(pluginDir, 'mcp', 'package-lock.json');
  if (fs.existsSync(lockPath)) {
    const lockObj = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    lockObj.version = version;
    if (lockObj.packages?.['']) lockObj.packages[''].version = version;
    fs.writeFileSync(lockPath, `${JSON.stringify(lockObj, null, 2)}\n`, 'utf8');
    console.log(`  [version-sync] updated ${lockPath} -> ${version}`);
  }
  replaceInFile(
    path.join(pluginDir, 'mcp', 'server.mjs'),
    /(\{\s*name:\s*'nagi-team-control-panel',\s*version:\s*')[^']+(')/,
    `$1${version}$2`,
  );
  replaceInFile(
    path.join(pluginDir, 'mcp', 'ui-src', 'app.js'),
    /(new App\(\{\s*name:\s*'Nagi Team Control Panel',\s*version:\s*')[^']+(')/,
    `$1${version}$2`,
  );
  replaceInFile(path.join(WORKSPACE_ROOT, 'package.json'), /"version"\s*:\s*"[^"]+"/, `"version": "${version}"`);
}

function verifyVersionConsistency(pluginDir) {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  const mcpPkg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp', 'package.json'), 'utf8'));
  const mcpLock = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp', 'package-lock.json'), 'utf8'));
  const wsPkg = JSON.parse(fs.readFileSync(path.join(WORKSPACE_ROOT, 'package.json'), 'utf8'));
  const serverSrc = fs.readFileSync(path.join(pluginDir, 'mcp', 'server.mjs'), 'utf8');
  const appSrc = fs.readFileSync(path.join(pluginDir, 'mcp', 'ui-src', 'app.js'), 'utf8');

  const serverVer = serverSrc.match(/name:\s*'nagi-team-control-panel',\s*version:\s*'([^']+)'/)?.[1];
  const appVer = appSrc.match(/name:\s*'Nagi Team Control Panel',\s*version:\s*'([^']+)'/)?.[1];

  const versions = {
    'plugin.json': pluginJson.version,
    'mcp/package.json': mcpPkg.version,
    'mcp/package-lock.json(root)': mcpLock.version,
    'mcp/package-lock.json(pkg)': mcpLock.packages?.['']?.version,
    'workspace/package.json': wsPkg.version,
    'mcp/server.mjs': serverVer,
    'mcp/ui-src/app.js': appVer,
  };
  const unique = new Set(Object.values(versions));
  if (unique.size !== 1 || !pluginJson.version) {
    throw new Error(`版本号不一致，请先使用 --version 统一：\n${JSON.stringify(versions, null, 2)}`);
  }
  console.log(`==> [version-check] 全部 7 处版本号一致：v${pluginJson.version}`);
  return pluginJson.version;
}

function renderInstallMd(version) {
  return `# Nagi Team v${version} 安装与打包说明（Antigravity 主控版）

本发布包包含完整的 **Nagi Team v${version}** 插件源码、预构建单文件双模 MCP App 控制中心 UI（\`mcp/ui/dist/app.html\`）、Windows 桌面常驻悬浮窗（\`scripts/nagi-hud.ps1\`）、DAG 依赖派单内核（\`scripts/lib/dag-runner.mjs\`）、三路流式容错脚本（Codex / CodeBuddy / DSH Our Free Model 26 条白名单）以及纯净默认配置模板。包内**不含任何个人账号凭据、API Key 或会话日志**。

## 目录结构

\`\`\`text
nagi-team-v${version}/
├── install.ps1          # Windows 事务安全安装脚本（预检依赖、暂存安装、失败自动回滚）
├── INSTALL.md           # 本说明文档
├── README.md            # 完整项目总览文档
├── MANIFEST.json        # 发布清单与全部文件 SHA-256 校验值
├── defaults/            # 纯净默认配置模板（team-config.json / team.md / AGENTS.md）
├── tests/               # 全量自动化测试套件
└── nagi-team/           # Antigravity 原生插件目录
    ├── plugin.json
    ├── mcp_config.json
    ├── rules/AGENTS.md  # 与默认配置一致的纯净规则文件
    ├── skills/          # team & setup-team
    ├── scripts/         # nagi-dispatch / dag-dispatch / codex / codebuddy / ofm / nagi-hud.ps1 / lib/*
    └── mcp/             # 10 工具精简版 MCP Server 与预构建单文件前端 UI
\`\`\`

## 快速安装（Windows PowerShell）

解压后在 \`nagi-team-v${version}\` 目录下运行：

\`\`\`powershell
powershell -ExecutionPolicy Bypass -File .\\install.ps1
\`\`\`

可选参数：
- \`-ForceConfig\`：覆盖已有的 \`~/.agents/team-config.json\` 与 \`~/.agents/team.md\`（默认保留已有用户配置，单缺文件自动补全）；
- \`-SkipNpmInstall\`：复用现有 \`mcp/node_modules\`，跳过 \`npm ci\`；
- \`-SkipLegacyMarketSync\`：仅安装到 Antigravity，不同步 \`~/.agents/nagi-team-plugins/\`；
- \`-ForceWhileActive\`：强制覆盖（默认通过 \`run-tracker.mjs\` 检测实时在途子任务，有活跃进程时拒绝覆盖）。
`;
}

function renderInstallPs1() {
  return `param(
  [switch]$ForceConfig,
  [switch]$SkipNpmInstall,
  [switch]$SkipLegacyMarketSync,
  [switch]$ForceWhileActive
)

$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $OutputEncoding

$packageRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$srcPlugin = Join-Path $packageRoot 'nagi-team'
$pluginsParent = Join-Path $env:USERPROFILE '.gemini\\config\\plugins'
$agyPluginDir = Join-Path $pluginsParent 'nagi-team'
$legacyPluginDir = Join-Path $env:USERPROFILE '.agents\\nagi-team-plugins\\plugins\\nagi-team'
$agentsDir = Join-Path $env:USERPROFILE '.agents'
$runtimeDir = if ($env:NAGI_RUNTIME_DIR) { $env:NAGI_RUNTIME_DIR } else { Join-Path $agentsDir 'nagi-team-runtime' }

if (-not (Test-Path $srcPlugin)) {
  throw "未找到插件源码目录：$srcPlugin"
}

# P1-13: Pre-flight check for node & npm before touching existing installation
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw '未检测到 Node.js（需要 Node.js 20+），已中止安装，原有配置与插件未改动。'
}
if (-not $SkipNpmInstall -and -not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw '未检测到 npm，已中止安装（若需复用已有 node_modules 可传 -SkipNpmInstall）。'
}

# P2-07: Use real run-tracker listActiveRuns() (filters stale PIDs and respects NAGI_RUNTIME_DIR)
if (-not $ForceWhileActive) {
  $trackerPath = Join-Path $srcPlugin 'scripts\\lib\\run-tracker.mjs'
  if (Test-Path $trackerPath) {
    $activeCountRaw = node --input-type=module -e "import { pathToFileURL } from 'node:url'; const m = await import(pathToFileURL(process.argv[1]).href); console.log(m.listActiveRuns(process.argv[2]).length);" "$trackerPath" "$runtimeDir" 2>$null
    $activeCount = 0
    [void][int]::TryParse(($activeCountRaw | Select-Object -Last 1), [ref]$activeCount)
    if ($activeCount -gt 0) {
      Write-Host "检测到 $activeCount 个实时在途子任务运行中，请先等待任务结束或在面板执行优雅停机（Drain），或显式传 -ForceWhileActive。" -ForegroundColor Yellow
      exit 4
    }
  }
}

Write-Host '=== 1. 事务暂存并准备依赖 ===' -ForegroundColor Cyan
New-Item -ItemType Directory -Path $pluginsParent -Force | Out-Null
$stamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
$stagingDir = Join-Path $pluginsParent ".nagi-team-staging-$stamp"
$backupDir = Join-Path $pluginsParent ".nagi-team-backup-$stamp"

try {
  Copy-Item -Recurse -Force $srcPlugin $stagingDir

  $existingNm = Join-Path $agyPluginDir 'mcp\\node_modules'
  $stagingNm = Join-Path $stagingDir 'mcp\\node_modules'
  if ($SkipNpmInstall) {
    if (Test-Path $existingNm) {
      Write-Host '跳过 npm install，正在复用已有 mcp/node_modules...'
      Copy-Item -Recurse -Force $existingNm $stagingNm
    } else {
      throw '指定了 -SkipNpmInstall，但目标目录不存在可复用的 mcp/node_modules，已中止安装。'
    }
  } else {
    Write-Host '=== 2. 在暂存目录安装 MCP App 运行时依赖 ===' -ForegroundColor Cyan
    Push-Location (Join-Path $stagingDir 'mcp')
    try {
      if (Test-Path 'package-lock.json') {
        npm ci --omit=dev --no-audit --no-fund
      } else {
        npm install --omit=dev --no-audit --no-fund
      }
      if ($LASTEXITCODE -ne 0) { throw "npm 安装失败（退出码 $LASTEXITCODE），旧插件完好未受影响。" }
    } finally {
      Pop-Location
    }
  }

  Write-Host '=== 3. 事务切换 Antigravity 原生插件 ===' -ForegroundColor Cyan
  $hadExisting = Test-Path $agyPluginDir
  if ($hadExisting) {
    Move-Item -Path $agyPluginDir -Destination $backupDir
  }
  try {
    Move-Item -Path $stagingDir -Destination $agyPluginDir
  } catch {
    if ($hadExisting -and (Test-Path $backupDir) -and -not (Test-Path $agyPluginDir)) {
      Move-Item -Path $backupDir -Destination $agyPluginDir
    }
    throw
  }
  if (Test-Path $backupDir) {
    Remove-Item -Recurse -Force $backupDir -ErrorAction SilentlyContinue
  }
  Write-Host "已写入：$agyPluginDir"
} catch {
  if (Test-Path $stagingDir) {
    Remove-Item -Recurse -Force $stagingDir -ErrorAction SilentlyContinue
  }
  throw
}

if (-not $SkipLegacyMarketSync) {
  Write-Host '=== 4. 同步本地兼容插件目录 ===' -ForegroundColor Cyan
  New-Item -ItemType Directory -Path $legacyPluginDir -Force | Out-Null
  foreach ($sub in @('skills', 'scripts', 'README.md', 'UPSTREAM.md')) {
    $from = Join-Path $agyPluginDir $sub
    $to = Join-Path $legacyPluginDir $sub
    if (Test-Path $from) {
      # P2-07: Remove existing destination before Copy-Item to prevent nested directory duplication
      if (Test-Path $to) { Remove-Item -Recurse -Force $to }
      Copy-Item -Recurse -Force $from $to
    }
  }
  Write-Host "已同步：$legacyPluginDir"
}

Write-Host '=== 5. 初始化共享配置与模型表 ===' -ForegroundColor Cyan
New-Item -ItemType Directory -Path $agentsDir -Force | Out-Null
$cfgDst = Join-Path $agentsDir 'team-config.json'
$mdDst = Join-Path $agentsDir 'team.md'
if ($ForceConfig -or -not (Test-Path $cfgDst)) {
  Copy-Item -Force (Join-Path $packageRoot 'defaults\\team-config.json') $cfgDst
  Write-Host "已写入默认配置：$cfgDst"
} else {
  Write-Host "保留已有配置：$cfgDst（如需覆盖请传 -ForceConfig）"
}
if ($ForceConfig -or -not (Test-Path $mdDst)) {
  Copy-Item -Force (Join-Path $packageRoot 'defaults\\team.md') $mdDst
  Write-Host "已写入默认模型表：$mdDst"
} else {
  Write-Host "保留已有模型表：$mdDst"
}

Write-Host '=== 6. 尝试触发 Antigravity MCP 热加载 ===' -ForegroundColor Cyan
if ($env:ANTIGRAVITY_CSRF_TOKEN) {
  $addr = if ($env:ANTIGRAVITY_LS_ADDRESS) { $env:ANTIGRAVITY_LS_ADDRESS } else { 'localhost:5387' }
  $headers = @{ 'Content-Type' = 'application/json'; 'x-codeium-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN }
  try {
    Invoke-RestMethod -Uri "http://$addr/exa.language_server_pb.LanguageServerService/RefreshMcpServers" -Method Post -Headers $headers -Body '{}' -TimeoutSec 15 | Out-Null
    Write-Host 'Antigravity MCP 服务热加载成功！可在左侧边栏或辅助面板 "+" 菜单打开「Nagi Team」。' -ForegroundColor Green
  } catch {
    Write-Host "热加载调用未成功（$($_.Exception.Message)），重启或刷新 Antigravity MCP 设置即可生效。" -ForegroundColor Yellow
  }
} else {
  Write-Host '安装完成！若 Antigravity 正在运行，请在 MCP Servers 设置中点击刷新，或直接重启 Antigravity 即可在侧边栏看到「Nagi Team」。' -ForegroundColor Green
}
`;
}

function createZipArchive(sourceDir, zipPath) {
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($env:NAGI_ZIP_SRC, $env:NAGI_ZIP_DST, [System.IO.Compression.CompressionLevel]::Optimal, $true)
`;
  runChecked('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
    label: 'zip-pack',
    env: { ...process.env, NAGI_ZIP_SRC: sourceDir, NAGI_ZIP_DST: zipPath },
  });
}

function updateSha256Sums(distDir) {
  const zips = fs
    .readdirSync(distDir)
    .filter((name) => /^nagi-team-v[\d.]+\.zip$/i.test(name))
    .sort();
  const lines = zips.map((name) => `${sha256File(path.join(distDir, name))}  ${name}`);
  const outPath = path.join(distDir, 'SHA256SUMS.txt');
  fs.writeFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  return { outPath, entries: lines };
}

async function main() {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      'plugin-dir': { type: 'string', default: DEFAULT_PLUGIN_DIR },
      'verify-only': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'skip-tests': { type: 'boolean', default: false },
    },
  });

  const pluginDir = path.resolve(values['plugin-dir']);
  if (!fs.existsSync(path.join(pluginDir, 'plugin.json'))) {
    throw new Error(`未找到有效插件目录：${pluginDir}`);
  }

  const readOnlyMode = values['verify-only'] || values['dry-run'];
  if (readOnlyMode && values.version) {
    throw new Error('--verify-only / --dry-run 为只读验证模式，禁止同时传 --version 修改源码');
  }

  // 0. Check active runs before mutating plugin files
  const { listActiveRuns } = await import(pathToFileURL(path.join(pluginDir, 'scripts', 'lib', 'run-tracker.mjs')).href);
  const activeRuns = listActiveRuns();
  if (activeRuns.length > 0 && !readOnlyMode) {
    throw new Error(`检测到 ${activeRuns.length} 个在途子任务运行中，禁止在运行态执行构建/发包修改插件文件`);
  }

  // 1. Sync or verify versions
  if (values.version) {
    if (!/^\d+\.\d+\.\d+$/.test(values.version)) {
      throw new Error(`无效版本号格式（期望 x.y.z）：${values.version}`);
    }
    syncVersionEverywhere(pluginDir, values.version);
  }
  const version = verifyVersionConsistency(pluginDir);

  // 2. Build single-file MCP App UI (P2-08: isolated temp output when readOnlyMode)
  let tempUiDir = null;
  let allowlistedFiles;
  const builtUiPath = readOnlyMode
    ? path.join((tempUiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-ui-verify-'))), 'app.html')
    : path.join(pluginDir, 'mcp', 'ui', 'dist', 'app.html');
  try {
    runChecked(process.execPath, [path.join(pluginDir, 'mcp', 'build-ui.mjs')], {
      cwd: path.join(pluginDir, 'mcp'),
      label: readOnlyMode ? 'build-ui(isolated)' : 'build-ui',
      env: readOnlyMode ? { ...process.env, NAGI_UI_OUT_PATH: builtUiPath } : process.env,
    });
    if (!fs.existsSync(builtUiPath) || fs.statSync(builtUiPath).size < 10000) {
      throw new Error(`UI 构建产物异常：${builtUiPath}`);
    }

    // 3. Syntax-check every allowlisted .mjs / .cjs under plugin
    console.log('\n==> [syntax-check] 校验所有白名单脚本语法');
    allowlistedFiles = collectAllowlistedPluginFiles(pluginDir);
    const scriptFiles = allowlistedFiles.filter((f) => /\.(mjs|cjs)$/.test(f.rel));
    for (const f of scriptFiles) {
      const chk = spawnSync(process.execPath, ['--check', f.full], { encoding: 'utf8', windowsHide: true });
      if (chk.status !== 0) {
        throw new Error(`语法检查失败: ${f.full}\n${chk.stderr || chk.stdout}`);
      }
    }
    console.log(`  通过 ${scriptFiles.length} 个脚本语法检查`);

    // 4. Run full automated test suites (P2-08: isolate AGENTS.md via temp path so tests never mutate live rules)
    if (!values['skip-tests']) {
      const tmpAgentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagi-test-agents-'));
      try {
        const testEnv = {
          ...process.env,
          NAGI_RUNTIME_DIR: path.join(tmpAgentsDir, 'runtime'),
          NAGI_CODEX_SESSIONS_DIR: path.join(tmpAgentsDir, 'codex-sessions'),
          NAGI_TEST_PLUGIN_DIR: pluginDir,
          NAGI_UI_HTML: builtUiPath,
          NAGI_AGENTS_MD_PATH: path.join(tmpAgentsDir, 'AGENTS.md'),
        };
        // A verify launched by Nagi must not inherit the parent task's live account pool or paths.
        for (const name of ['NAGI_PARENT_RUN_ID', 'NAGI_TEAM_CONFIG_PATH', 'NAGI_USAGE_LEDGER_PATH',
          'NAGI_TEAM_MD_PATH', 'NAGI_PROFILES_PATH', 'NAGI_HEALTH_PATH']) delete testEnv[name];
        const transportTest = path.join(WORKSPACE_ROOT, 'work', 'nagi-codebuddy-windows', 'transport.test.cjs');
        const codebuddyScript = path.join(pluginDir, 'scripts', 'codebuddy-text.cjs');
        const transportEnv = { ...testEnv };
        // Each transport fixture sets its own USERPROFILE and needs an independent health file.
        delete transportEnv.NAGI_RUNTIME_DIR;
        runChecked(process.execPath, [transportTest, codebuddyScript], { label: 'test-transport', env: transportEnv });

        const v2TestsDir = path.join(WORKSPACE_ROOT, 'work', 'v2-tests');
        const testFiles = fs
          .readdirSync(v2TestsDir)
          .filter((name) => name.endsWith('.test.mjs'))
          .sort()
          .map((name) => path.join(v2TestsDir, name));
        runChecked(process.execPath, ['--test', ...testFiles], { label: 'test-v2-suites', env: testEnv });
      } finally {
        fs.rmSync(tmpAgentsDir, { recursive: true, force: true });
      }
    }
  } finally {
    if (tempUiDir) fs.rmSync(tempUiDir, { recursive: true, force: true });
  }

  if (values['verify-only']) {
    console.log(`\n✅ 只读验证门禁全部通过（v${version}，未修改任何工作区或插件文件）`);
    return;
  }

  const distDir = path.join(WORKSPACE_ROOT, 'dist');
  const releaseFolderName = `nagi-team-v${version}`;
  const stageDir = path.join(distDir, releaseFolderName);
  const zipPath = path.join(distDir, `${releaseFolderName}.zip`);

  if (values['dry-run']) {
    console.log(`\n🧪 [dry-run] 白名单校验通过：预计打包 ${allowlistedFiles.length} 个插件文件 -> ${zipPath}`);
    return;
  }

  // 5. Assemble clean portable distribution directory via strict allowlist
  console.log(`\n==> [assemble] 按白名单组装便携发布目录：${stageDir}`);
  fs.mkdirSync(distDir, { recursive: true });
  if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  const pluginCopied = copyAllowlistedPluginDir(pluginDir, path.join(stageDir, 'nagi-team'));

  // P1-14: Generate pristine default config, team.md AND overwrite packaged rules/AGENTS.md from defaultCfg
  // so local budgetMode/personal toggles NEVER leak into the portable distribution!
  const { createDefaultConfig, renderTeamMarkdown, renderAgentsRulesMarkdown } = await import(
    pathToFileURL(path.join(pluginDir, 'scripts', 'lib', 'config-store.mjs')).href
  );
  const defaultCfg = createDefaultConfig();
  const pristineAgentsMd = renderAgentsRulesMarkdown(defaultCfg);
  const pristineTeamMd = renderTeamMarkdown(defaultCfg);

  const defaultsDir = path.join(stageDir, 'defaults');
  fs.mkdirSync(defaultsDir, { recursive: true });
  fs.writeFileSync(path.join(defaultsDir, 'team-config.json'), `${JSON.stringify(defaultCfg, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(defaultsDir, 'team.md'), pristineTeamMd, 'utf8');
  fs.writeFileSync(path.join(defaultsDir, 'AGENTS.md'), pristineAgentsMd, 'utf8');
  fs.writeFileSync(path.join(stageDir, 'nagi-team', 'rules', 'AGENTS.md'), pristineAgentsMd, 'utf8');

  // Copy automated test suites
  const testsDst = path.join(stageDir, 'tests');
  fs.mkdirSync(testsDst, { recursive: true });
  for (const name of fs.readdirSync(path.join(WORKSPACE_ROOT, 'work', 'v2-tests')).filter((n) => n.endsWith('.test.mjs'))) {
    fs.copyFileSync(path.join(WORKSPACE_ROOT, 'work', 'v2-tests', name), path.join(testsDst, name));
  }
  fs.copyFileSync(
    path.join(WORKSPACE_ROOT, 'work', 'nagi-codebuddy-windows', 'transport.test.cjs'),
    path.join(testsDst, 'transport.test.cjs'),
  );

  // Docs & Windows installer (UTF-8 WITH BOM for PowerShell 5.1)
  fs.copyFileSync(path.join(WORKSPACE_ROOT, 'README.md'), path.join(stageDir, 'README.md'));
  fs.writeFileSync(path.join(stageDir, 'INSTALL.md'), renderInstallMd(version), 'utf8');
  fs.writeFileSync(path.join(stageDir, 'install.ps1'), `\uFEFF${renderInstallPs1()}`, 'utf8');

  // 6. Generate MANIFEST.json
  const allPackagedFiles = walkAllFiles(stageDir, stageDir);
  let totalBytes = 0;
  const manifestEntries = allPackagedFiles.map((f) => {
    const bytes = fs.statSync(f.full).size;
    totalBytes += bytes;
    return {
      path: f.rel,
      bytes,
      sha256: sha256File(f.full),
    };
  });
  const manifest = {
    name: 'nagi-team',
    version,
    edition: 'Antigravity Primary + Dual-Mode MCP App + DAG Batch + Streaming Hardened',
    packagedAt: new Date().toISOString(),
    fileCount: manifestEntries.length,
    totalBytes,
    files: manifestEntries,
  };
  fs.writeFileSync(path.join(stageDir, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // 7. Create portable zip & update SHA256SUMS.txt
  createZipArchive(stageDir, zipPath);
  const sums = updateSha256Sums(distDir);
  const zipSizeKb = (fs.statSync(zipPath).size / 1024).toFixed(1);

  console.log('\n🎉 发布包构建完成！');
  console.log(`  - 版本号: v${version}`);
  console.log(`  - 插件白名单文件: ${pluginCopied} 项 | 总文件数: ${manifestEntries.length} 项`);
  console.log(`  - 压缩包: ${zipPath} (${zipSizeKb} KB)`);
  console.log(`  - 校验表: ${sums.outPath}`);
  for (const line of sums.entries) console.log(`    ${line}`);
}

main().catch((err) => {
  console.error(`\n❌ Release failed: ${err?.message || err}`);
  process.exitCode = 1;
});
