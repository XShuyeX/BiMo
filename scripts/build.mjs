import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'plugins', 'bimo', 'dist');

async function main() {
  fs.mkdirSync(DIST, { recursive: true });

  // 1. Bundle MCP server to plugins/bimo/dist/server.cjs
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'server.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: path.join(DIST, 'server.cjs'),
    sourcemap: false,
    logLevel: 'info',
  });

  // 2. Bundle UI script in memory and inline into template.html -> plugins/bimo/dist/app.html
  const uiBuild = await esbuild.build({
    entryPoints: [path.join(ROOT, 'ui', 'app.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2020',
    minify: true,
    write: false,
    logLevel: 'info',
  });

  const jsCode = uiBuild.outputFiles[0].text;
  const cssCode = fs.readFileSync(path.join(ROOT, 'ui', 'styles.css'), 'utf8');
  const templateHtml = fs.readFileSync(path.join(ROOT, 'ui', 'template.html'), 'utf8');

  const finalHtml = templateHtml
    .replace('/* __INLINED_CSS__ */', () => cssCode)
    .replace('/* __INLINED_JS__ */', () => jsCode);

  const appHtmlPath = path.join(DIST, 'app.html');
  fs.writeFileSync(appHtmlPath, finalHtml, 'utf8');

  const htmlBytes = Buffer.byteLength(finalHtml, 'utf8');
  console.log(`[build] plugins/bimo/dist/app.html size: ${(htmlBytes / 1024).toFixed(1)} KiB`);
}

main().catch((err) => {
  console.error('[build] Failed:', err);
  process.exit(1);
});
