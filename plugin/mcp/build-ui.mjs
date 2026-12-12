import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cssPath = path.join(__dirname, 'ui-src', 'styles.css');
const entryPath = path.join(__dirname, 'ui-src', 'app.js');
const outDir = path.join(__dirname, 'ui', 'dist');
const outHtmlPath = process.env.NAGI_UI_OUT_PATH ? path.resolve(process.env.NAGI_UI_OUT_PATH) : path.join(outDir, 'app.html');

const bundled = await esbuild.build({
  entryPoints: [entryPath],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  charset: 'utf8',
  minify: true,
  write: false,
});

const jsCode = bundled.outputFiles[0].text.replaceAll('</script>', '<\\/script>');
const cssCode = fs.readFileSync(cssPath, 'utf8');

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Nagi Team 控制中心</title>
  <style>${cssCode}</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">${jsCode}</script>
</body>
</html>
`;

fs.mkdirSync(path.dirname(outHtmlPath), { recursive: true });
fs.writeFileSync(outHtmlPath, html, 'utf8');
console.log(`Built single-file MCP App UI: ${outHtmlPath} (${Buffer.byteLength(html, 'utf8')} bytes)`);
