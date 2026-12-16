import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const PLUGIN_ASSETS = path.join(ROOT, 'plugin-assets');
const PLUGINS_ROOT = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const INSTALL_DIR = path.join(PLUGINS_ROOT, 'bimo');
const OLD_DIR = path.join(PLUGINS_ROOT, 'dual-orchestrator');

function copyRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, dstPath);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function cleanDirContents(targetDir) {
  if (!fs.existsSync(targetDir)) return;
  try {
    fs.rmSync(targetDir, { recursive: true, force: true });
    return;
  } catch {
    // If Windows holds a directory watch handle, remove inner files/subfolders cleanly
  }
  for (const item of ['plugin.json', 'mcp_config.json', 'rules', 'skills', 'dist', 'assets']) {
    const p = path.join(targetDir, item);
    if (fs.existsSync(p)) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch (err) {
        console.warn(`[install] Could not remove ${p}:`, err instanceof Error ? err.message : err);
      }
    }
  }
}

cleanDirContents(OLD_DIR);
copyRecursive(PLUGIN_ASSETS, INSTALL_DIR);

const installDist = path.join(INSTALL_DIR, 'dist');
fs.mkdirSync(installDist, { recursive: true });
fs.copyFileSync(path.join(DIST, 'server.cjs'), path.join(installDist, 'server.cjs'));
fs.copyFileSync(path.join(DIST, 'app.html'), path.join(installDist, 'app.html'));

const serverCjs = path.join(installDist, 'server.cjs');
const serverCjsForward = serverCjs.replace(/\\/g, '/');
console.log(`[install] Installed BiMo plugin to: ${INSTALL_DIR}`);
console.log(`[install] MCP server path: ${serverCjsForward}`);
console.log(`[install] Register in Codex CLI / Desktop:`);
console.log(`          codex mcp add bimo -- node "${serverCjsForward}"`);
