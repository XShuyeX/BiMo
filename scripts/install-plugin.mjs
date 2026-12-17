import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_SRC = path.join(ROOT, 'plugins', 'bimo');

export const MANAGED_MARKER_FILE = '.bimo-managed.json';
const MANAGED_ITEMS = [
  MANAGED_MARKER_FILE,
  'plugin.json',
  'mcp_config.json',
  'rules',
  'skills',
  'dist',
  'assets',
];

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

export function getCodexCacheRoot() {
  if (process.env.BIMO_CODEX_CACHE_DIR && process.env.BIMO_CODEX_CACHE_DIR.trim()) {
    return path.resolve(process.env.BIMO_CODEX_CACHE_DIR.trim());
  }
  return path.join(os.homedir(), '.codex', 'plugins', 'cache', 'bimo', 'bimo');
}

const SKIP_FOR_ANTIGRAVITY = new Set(['.codex-plugin', 'meta.json', 'codex-cache', MANAGED_MARKER_FILE]);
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

export class UnsafePathError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnsafePathError';
  }
}

function normForCompare(p) {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isNestedOrEqual(a, b) {
  const na = normForCompare(a);
  const nb = normForCompare(b);
  if (na === nb) return true;
  const sep = process.platform === 'win32' ? '\\' : path.sep;
  return na.startsWith(nb + sep) || nb.startsWith(na + sep);
}

export function assertSafeInstallTarget(installDir, backupsRoot = getBackupsRoot()) {
  const resolvedInstall = path.resolve(installDir);
  const resolvedBackup = path.resolve(backupsRoot);
  const installNorm = normForCompare(resolvedInstall);

  const rootParsed = path.parse(resolvedInstall).root;
  if (!installNorm || installNorm === normForCompare(rootParsed)) {
    throw new UnsafePathError(`Refusing filesystem root path as install target: ${resolvedInstall}`);
  }

  const forbiddenExact = [
    os.homedir(),
    os.tmpdir(),
    process.env.TEMP,
    process.env.TMP,
    process.env.APPDATA,
    process.env.LOCALAPPDATA,
    process.env.SystemRoot,
    process.env.WINDIR,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramData,
  ]
    .filter((p) => typeof p === 'string' && p.trim().length > 0)
    .map((p) => normForCompare(p));

  if (forbiddenExact.includes(installNorm)) {
    throw new UnsafePathError(`Refusing system/home directory as install target: ${resolvedInstall}`);
  }

  // Reject critical OS subtrees (C:\Windows\..., C:\Program Files\...)
  const criticalPrefixes = [
    process.env.SystemRoot || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    process.env.ProgramData || 'C:\\ProgramData',
  ].map((p) => normForCompare(p));
  for (const prefix of criticalPrefixes) {
    const sep = process.platform === 'win32' ? '\\' : path.sep;
    if (installNorm === prefix || installNorm.startsWith(prefix + sep)) {
      throw new UnsafePathError(`Refusing protected OS directory as install target: ${resolvedInstall}`);
    }
  }

  if (isNestedOrEqual(resolvedInstall, resolvedBackup)) {
    throw new UnsafePathError(
      `Install directory (${resolvedInstall}) and backup directory (${resolvedBackup}) must not overlap or contain each other.`,
    );
  }

  return { resolvedInstall, resolvedBackup };
}

export function computeSha256(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex').toLowerCase();
}

export function parseSha256Sums(sumsText) {
  const entries = new Map();
  for (const rawLine of String(sumsText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match) {
      entries.set(path.basename(match[2].trim()), match[1].toLowerCase());
    }
  }
  return entries;
}

export function verifyArchiveSha256(filePath, sumsText, expectedName = path.basename(filePath)) {
  const entries = parseSha256Sums(sumsText);
  const expected = entries.get(expectedName);
  if (!expected) {
    throw new Error(`SHA256SUMS missing entry for ${expectedName}`);
  }
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing archive for SHA-256 verification: ${filePath}`);
  }
  const actual = computeSha256(filePath);
  if (actual !== expected) {
    throw new Error(
      `SHA-256 checksum mismatch for ${expectedName}: expected ${expected}, got ${actual}`,
    );
  }
  return true;
}

export function verifySha256Sums(distDir, sumsText) {
  const entries = parseSha256Sums(sumsText);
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

function readPluginManifest(dir) {
  try {
    const p = path.join(dir, 'plugin.json');
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  } catch {
    // ignore
  }
  return null;
}

function readPluginVersion(dir) {
  const manifest = readPluginManifest(dir);
  return typeof manifest?.version === 'string' ? manifest.version : null;
}

function writeManagedMarker(targetDir, version) {
  const marker = {
    managedBy: 'bimo',
    pluginName: 'bimo',
    version: version || readPluginVersion(targetDir) || 'unknown',
    installedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(targetDir, MANAGED_MARKER_FILE), JSON.stringify(marker, null, 2), 'utf8');
}

function assertOwnedBiMoInstallDir(targetDir) {
  const manifest = readPluginManifest(targetDir);
  if (!manifest || manifest.name !== 'bimo') {
    throw new UnsafePathError(
      `Refusing operation: ${targetDir} does not contain a valid BiMo plugin.json (name="bimo").`,
    );
  }
  const markerPath = path.join(targetDir, MANAGED_MARKER_FILE);
  if (fs.existsSync(markerPath)) {
    let marker = null;
    try {
      marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    } catch {
      throw new UnsafePathError(`Refusing operation: corrupted ownership marker in ${targetDir}.`);
    }
    if (marker?.managedBy !== 'bimo' || marker?.pluginName !== 'bimo') {
      throw new UnsafePathError(`Refusing operation: invalid ownership marker in ${targetDir}.`);
    }
    return true;
  }
  // Allow upgrading/removing pre-v1.2.3 BiMo installs that have matching plugin layout
  const hasBimoLayout =
    fs.existsSync(path.join(targetDir, 'mcp_config.json')) &&
    fs.existsSync(path.join(targetDir, 'dist', 'server.cjs'));
  if (!hasBimoLayout) {
    throw new UnsafePathError(
      `Refusing operation: ${targetDir} lacks BiMo managed marker and expected plugin structure.`,
    );
  }
  return true;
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

  let hasCodexCacheBackup = false;
  const codexCacheRoot = getCodexCacheRoot();
  const codexVersion = codexMeta?.codexVersion ?? null;
  if (codexMeta?.codexInstalled && codexVersion) {
    const cacheSrc = path.join(codexCacheRoot, codexVersion);
    if (fs.existsSync(cacheSrc)) {
      copyRecursive(cacheSrc, path.join(backupDir, 'codex-cache', codexVersion), false);
      hasCodexCacheBackup = true;
    }
  }

  const meta = {
    version: readPluginVersion(sourceDir),
    createdAt: new Date().toISOString(),
    codexInstalled: Boolean(codexMeta?.codexInstalled),
    codexVersion,
    hasCodexCacheBackup,
  };
  fs.writeFileSync(path.join(backupDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  pruneOldBackups(backupsRoot, 5);
  return backupDir;
}

function cleanTargetFiles(targetDir) {
  if (!fs.existsSync(targetDir)) return;
  for (const item of MANAGED_ITEMS) {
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
  assertSafeInstallTarget(installDir, getBackupsRoot());
  if (fs.existsSync(installDir)) {
    assertOwnedBiMoInstallDir(installDir);
  }
  cleanTargetFiles(installDir);
  copyRecursive(backupDir, installDir, true);
  verifyInstalledFiles(installDir);
  writeManagedMarker(installDir, readPluginVersion(installDir));
  return {
    installDir,
    meta: readBackupMeta(backupDir),
  };
}

export function restoreCodexCacheFromBackup(backupDir) {
  const meta = readBackupMeta(backupDir);
  if (!meta?.hasCodexCacheBackup || !meta?.codexVersion) {
    return false;
  }
  const srcCache = path.join(backupDir, 'codex-cache', meta.codexVersion);
  if (!fs.existsSync(srcCache)) {
    return false;
  }
  const dstCache = path.join(getCodexCacheRoot(), meta.codexVersion);
  copyRecursive(srcCache, dstCache, false);
  return true;
}

export function safeUninstallPluginFiles() {
  const installDir = getInstallDir();
  const backupsRoot = getBackupsRoot();
  assertSafeInstallTarget(installDir, backupsRoot);

  if (!fs.existsSync(installDir)) {
    return { removed: false, skippedMissing: true, leftUnmanagedFiles: false };
  }

  assertOwnedBiMoInstallDir(installDir);

  for (const item of MANAGED_ITEMS) {
    const p = path.join(installDir, item);
    if (fs.existsSync(p)) {
      fs.rmSync(p, { recursive: true, force: true });
    }
  }

  const remaining = fs.readdirSync(installDir);
  if (remaining.length === 0) {
    fs.rmdirSync(installDir);
    return { removed: true, skippedMissing: false, leftUnmanagedFiles: false };
  }

  return { removed: false, skippedMissing: false, leftUnmanagedFiles: true };
}

export function installPluginFiles(options = {}) {
  const { removeLegacy = false, sourceDir = PLUGIN_SRC, codexMeta = null } = options;
  const installDir = getInstallDir();
  const legacyDir = getLegacyDir();
  const backupsRoot = getBackupsRoot();

  assertSafeInstallTarget(installDir, backupsRoot);

  if (!fs.existsSync(sourceDir)) {
    throw new Error(`Plugin source directory not found: ${sourceDir}`);
  }
  verifyInstalledFiles(sourceDir);

  if (fs.existsSync(installDir)) {
    assertOwnedBiMoInstallDir(installDir);
  }

  const backupDir = createBackup(installDir, codexMeta);
  try {
    cleanTargetFiles(installDir);
    copyRecursive(sourceDir, installDir, true);
    verifyInstalledFiles(installDir);
    writeManagedMarker(installDir, readPluginVersion(installDir));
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
    const legacyManifest = readPluginManifest(legacyDir);
    if (legacyManifest?.name === 'dual-orchestrator') {
      const legacyBackup = path.join(
        backupsRoot,
        `dual-orchestrator-${new Date().toISOString().replace(/[:.]/g, '-')}`,
      );
      copyRecursive(legacyDir, legacyBackup, false);
      fs.rmSync(legacyDir, { recursive: true, force: true });
      console.log(`[install] Legacy dual-orchestrator moved to backup and removed: ${legacyBackup}`);
    } else {
      console.log('[warn] Skipped --remove-legacy: directory is not dual-orchestrator.');
    }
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
