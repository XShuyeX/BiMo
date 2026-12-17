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
const BACKUPS_ROOT = path.join(os.homedir(), '.bimo', 'backups');

const SKIP_FOR_ANTIGRAVITY = new Set(['.codex-plugin']);
const REQUIRED_FILES = [
  'plugin.json',
  'mcp_config.json',
  path.join('dist', 'server.cjs'),
  path.join('dist', 'app.html'),
  path.join('skills', 'bimo', 'SKILL.md'),
];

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

function verifyInstalledFiles(targetDir) {
  for (const rel of REQUIRED_FILES) {
    const full = path.join(targetDir, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing required plugin file after install: ${rel}`);
    }
    const stat = fs.statSync(full);
    if (stat.size <= 0) {
      throw new Error(`Installed plugin file is empty: ${rel}`);
    }
  }
}

function createBackup(sourceDir) {
  if (!fs.existsSync(sourceDir)) {
    return null;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(BACKUPS_ROOT, `bimo-${stamp}`);
  copyRecursive(sourceDir, backupDir, false);
  pruneOldBackups(5);
  return backupDir;
}

function pruneOldBackups(keepCount) {
  if (!fs.existsSync(BACKUPS_ROOT)) return;
  const dirs = fs
    .readdirSync(BACKUPS_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('bimo-'))
    .map((d) => path.join(BACKUPS_ROOT, d.name))
    .sort()
    .reverse();

  for (const oldDir of dirs.slice(keepCount)) {
    try {
      fs.rmSync(oldDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures on locked backup dirs
    }
  }
}

function cleanTargetFiles(targetDir) {
  if (!fs.existsSync(targetDir)) return;
  for (const item of ['plugin.json', 'mcp_config.json', 'rules', 'skills', 'dist', 'assets']) {
    const p = path.join(targetDir, item);
    if (fs.existsSync(p)) {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // Ignore directory locks if host desktop app is open; overwrite files in place below
      }
    }
  }
}

export function getLatestBackup() {
  if (!fs.existsSync(BACKUPS_ROOT)) return null;
  const dirs = fs
    .readdirSync(BACKUPS_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('bimo-'))
    .map((d) => path.join(BACKUPS_ROOT, d.name))
    .sort()
    .reverse();
  return dirs[0] ?? null;
}

export function restoreBackup(backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) {
    throw new Error('No BiMo plugin backup snapshot found to restore.');
  }
  cleanTargetFiles(INSTALL_DIR);
  copyRecursive(backupDir, INSTALL_DIR, false);
  verifyInstalledFiles(INSTALL_DIR);
  return INSTALL_DIR;
}

export function installPluginFiles(options = {}) {
  const { removeLegacy = false } = options;

  if (!fs.existsSync(PLUGIN_SRC)) {
    throw new Error(`Plugin source directory not found: ${PLUGIN_SRC}`);
  }
  verifyInstalledFiles(PLUGIN_SRC);

  const backupDir = createBackup(INSTALL_DIR);
  try {
    cleanTargetFiles(INSTALL_DIR);
    copyRecursive(PLUGIN_SRC, INSTALL_DIR, true);
    verifyInstalledFiles(INSTALL_DIR);
  } catch (err) {
    if (backupDir && fs.existsSync(backupDir)) {
      try {
        restoreBackup(backupDir);
        console.error(`[install] Error occurred; rolled back BiMo plugin from backup: ${backupDir}`);
      } catch (rbErr) {
        console.error('[install] Rollback also encountered an error:', rbErr);
      }
    }
    throw err;
  }

  if (removeLegacy && fs.existsSync(OLD_DIR)) {
    const legacyBackup = path.join(
      BACKUPS_ROOT,
      `dual-orchestrator-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    );
    copyRecursive(OLD_DIR, legacyBackup, false);
    fs.rmSync(OLD_DIR, { recursive: true, force: true });
    console.log(`[install] Legacy dual-orchestrator moved to backup and removed: ${legacyBackup}`);
  }

  return {
    installDir: INSTALL_DIR,
    backupDir,
    serverCjs: path.join(INSTALL_DIR, 'dist', 'server.cjs'),
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--rollback')) {
    const latest = getLatestBackup();
    const restored = restoreBackup(latest);
    console.log(`[rollback] Restored BiMo plugin from ${latest} -> ${restored}`);
  } else {
    const res = installPluginFiles({ removeLegacy: args.has('--remove-legacy') });
    console.log(`[install] Installed BiMo plugin to: ${res.installDir}`);
    if (res.backupDir) {
      console.log(`[install] Previous version backed up to: ${res.backupDir}`);
    }
    console.log(`[install] MCP server path: ${res.serverCjs.replace(/\\/g, '/')}`);
    console.log('[install] Register in Codex CLI / Desktop:');
    console.log('          codex plugin marketplace add XShuyeX/BiMo');
    console.log('          codex plugin add bimo@bimo');
  }
}
