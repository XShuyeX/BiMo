import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_SRC = path.join(ROOT, 'plugins', 'bimo');

export function getInstallDir() {
  if (process.env.BIMO_INSTALL_DIR && process.env.BIMO_INSTALL_DIR.trim()) {
    return path.resolve(process.env.BIMO_INSTALL_DIR.trim());
  }
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', 'bimo');
}

export function getLegacyDir() {
  return path.join(path.dirname(getInstallDir()), 'dual-orchestrator');
}

export function getBackupsRoot() {
  if (process.env.BIMO_BACKUPS_DIR && process.env.BIMO_BACKUPS_DIR.trim()) {
    return path.resolve(process.env.BIMO_BACKUPS_DIR.trim());
  }
  return path.join(os.homedir(), '.bimo', 'backups');
}

const SKIP_FOR_ANTIGRAVITY = new Set(['.codex-plugin', 'meta.json']);
const REQUIRED_FILES = [
  'plugin.json',
  'mcp_config.json',
  path.join('dist', 'server.cjs'),
  path.join('dist', 'app.html'),
  path.join('skills', 'bimo', 'SKILL.md'),
];

export class RollbackFailedError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'RollbackFailedError';
    this.cause = cause;
  }
}

export function computeSha256(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

export function verifySha256Sums(distDir, sumsText) {
  const entries = new Map();
  for (const rawLine of String(sumsText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match) {
      entries.set(path.basename(match[2].trim()), match[1].toLowerCase());
    }
  }
  for (const fileName of ['server.cjs', 'app.html']) {
    const expected = entries.get(fileName);
    if (!expected) {
      throw new Error(`SHA256SUMS missing entry for ${fileName}`);
    }
    const target = path.join(distDir, fileName);
    if (!fs.existsSync(target)) {
      throw new Error(`Missing artifact for SHA-256 verification: ${fileName}`);
    }
    const actual = computeSha256(target);
    if (actual !== expected) {
      throw new Error(
        `SHA-256 checksum mismatch for ${fileName}: expected ${expected}, got ${actual}`,
      );
    }
  }
  return true;
}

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

export function verifyInstalledFiles(targetDir) {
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

function readPluginVersion(dir) {
  try {
    const p = path.join(dir, 'plugin.json');
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (typeof parsed.version === 'string') return parsed.version;
    }
  } catch {
    // ignore
  }
  return null;
}

function pruneOldBackups(backupsRoot, keepCount) {
  if (!fs.existsSync(backupsRoot)) return;
  const dirs = fs
    .readdirSync(backupsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('bimo-'))
    .map((d) => path.join(backupsRoot, d.name))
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

function createBackup(sourceDir, codexMeta = null) {
  if (!fs.existsSync(sourceDir)) {
    return null;
  }
  const backupsRoot = getBackupsRoot();
  const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}-${Math.random().toString(16).slice(2, 6)}`;
  const backupDir = path.join(backupsRoot, `bimo-${stamp}`);
  copyRecursive(sourceDir, backupDir, false);
  const meta = {
    version: readPluginVersion(sourceDir),
    createdAt: new Date().toISOString(),
    codexInstalled: Boolean(codexMeta?.codexInstalled),
    codexVersion: codexMeta?.codexVersion ?? null,
  };
  fs.writeFileSync(path.join(backupDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  pruneOldBackups(backupsRoot, 5);
  return backupDir;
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
  const backupsRoot = getBackupsRoot();
  if (!fs.existsSync(backupsRoot)) return null;
  const dirs = fs
    .readdirSync(backupsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('bimo-'))
    .map((d) => path.join(backupsRoot, d.name))
    .sort()
    .reverse();
  return dirs[0] ?? null;
}

export function readBackupMeta(backupDir) {
  try {
    const metaPath = path.join(backupDir, 'meta.json');
    if (fs.existsSync(metaPath)) {
      return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    }
  } catch {
    // ignore malformed backup metadata
  }
  return null;
}

export function restoreBackup(backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) {
    throw new Error('No BiMo plugin backup snapshot found to restore.');
  }
  const installDir = getInstallDir();
  cleanTargetFiles(installDir);
  copyRecursive(backupDir, installDir, true);
  verifyInstalledFiles(installDir);
  return {
    installDir,
    meta: readBackupMeta(backupDir),
  };
}

export function installPluginFiles(options = {}) {
  const { removeLegacy = false, sourceDir = PLUGIN_SRC, codexMeta = null } = options;
  const installDir = getInstallDir();
  const legacyDir = getLegacyDir();
  const backupsRoot = getBackupsRoot();

  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Plugin source directory not found: ${sourceDir}`);
  }
  verifyInstalledFiles(sourceDir);

  const backupDir = createBackup(installDir, codexMeta);
  try {
    cleanTargetFiles(installDir);
    copyRecursive(sourceDir, installDir, true);
    verifyInstalledFiles(installDir);
  } catch (err) {
    if (backupDir && fs.existsSync(backupDir)) {
      try {
        restoreBackup(backupDir);
        console.error(`[install] Error occurred; rolled back BiMo plugin from backup: ${backupDir}`);
      } catch (rbErr) {
        throw new RollbackFailedError(
          `Install failed AND automatic rollback from ${backupDir} failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
          err,
        );
      }
    }
    throw err;
  }

  if (removeLegacy && fs.existsSync(legacyDir)) {
    const legacyBackup = path.join(
      backupsRoot,
      `dual-orchestrator-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    );
    copyRecursive(legacyDir, legacyBackup, false);
    fs.rmSync(legacyDir, { recursive: true, force: true });
    console.log(`[install] Legacy dual-orchestrator moved to backup and removed: ${legacyBackup}`);
  }

  return {
    installDir,
    backupDir,
    serverCjs: path.join(installDir, 'dist', 'server.cjs'),
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  const args = new Set(process.argv.slice(2));
  if (args.has('--rollback')) {
    const latest = getLatestBackup();
    const res = restoreBackup(latest);
    console.log(`[rollback] Restored BiMo plugin from ${latest} -> ${res.installDir}`);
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
