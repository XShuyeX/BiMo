import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_SRC = path.join(ROOT, 'plugins', 'bimo');
const PLUGINS_ROOT = path.join(os.homedir(), '.gemini', 'config', 'plugins');
const INSTALL_DIR = path.join(PLUGINS_ROOT, 'bimo');
const OLD_DIR = path.join(PLUGINS_ROOT, 'dual-orchestrator');

const SKIP_FOR_ANTIGRAVITY = new Set(['.codex-plugin']);

function copyRecursive(srcDir, dstDir, isRoot = false) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (isRoot && SKIP_FOR_ANTIGRAVITY.has(entry.name)) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyRecursive(srcPath, dstPath, false);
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
    // ignore lock on directory itself
  }
  for (const item of ['plugin.json', 'mcp_config.json', 'rules', 'skills', 'dist', 'assets']) {
    const p = path.join(targetDir, item);
    if (fs.existsSync(p)) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

cleanDirContents(OLD_DIR);
copyRecursive(PLUGIN_SRC, INSTALL_DIR, true);

const serverCjs = path.join(INSTALL_DIR, 'dist', 'server.cjs');
const serverCjsForward = serverCjs.replace(/\\/g, '/');
console.log(`[install] Installed BiMo plugin to: ${INSTALL_DIR}`);
console.log(`[install] MCP server path: ${serverCjsForward}`);
console.log(`[install] Register in Codex CLI / Desktop:`);
console.log(`          codex plugin marketplace add XShuyeX/BiMo`);
console.log(`          codex plugin add bimo@bimo`);
