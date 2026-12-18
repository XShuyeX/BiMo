import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { removeCodexAgentsRule, syncCodexAgentsRule } from '../bin/bimo.mjs';
import {
  MANAGED_MARKER_FILE,
  UnsafePathError,
  assertSafeInstallTarget,
  computeSha256,
  getLatestBackup,
  installPluginFiles,
  restoreBackup,
  safeUninstallPluginFiles,
  verifyArchiveSha256,
  verifyInstalledFiles,
  verifySha256Sums,
} from './install-plugin.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(ROOT, 'bin', 'bimo.mjs');
const PLUGIN_SRC = path.join(ROOT, 'plugins', 'bimo');

function runCli(args, env) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-lifecycle-'));
const installDir = path.join(tmpRoot, 'plugins', 'bimo');
const backupsDir = path.join(tmpRoot, 'backups');
const codexCacheDir = path.join(tmpRoot, 'codex-cache');
const isoEnv = {
  BIMO_INSTALL_DIR: installDir,
  BIMO_BACKUPS_DIR: backupsDir,
  BIMO_CODEX_CACHE_DIR: codexCacheDir,
};

try {
  // 1. CLI --help & doctor --ci exit cleanly
  const helpRes = runCli(['--help'], isoEnv);
  assert.equal(helpRes.status, 0, `--help failed: ${helpRes.stderr}`);
  assert.ok(helpRes.stdout.includes('Exit codes:'));

  const ciDocRes = runCli(['doctor', '--ci'], isoEnv);
  assert.equal(ciDocRes.status, 0, `doctor --ci failed: ${ciDocRes.stdout}\n${ciDocRes.stderr}`);

  // 2. Doctor on missing local install fails cleanly (does NOT mask missing install with repo fallback)
  const missingDocRes = runCli(['doctor', '--skip-cli-checks'], isoEnv);
  assert.equal(missingDocRes.status, 1, 'doctor must fail with exit code 1 when installed plugin is missing');

  // 3. Fresh install via CLI (isolated directory, skipping external CLIs)
  const installRes = runCli(['install', '--skip-codex', '--skip-cli-checks'], isoEnv);
  assert.equal(installRes.status, 0, `isolated install failed: ${installRes.stdout}\n${installRes.stderr}`);
  verifyInstalledFiles(installDir);
  assert.equal(fs.existsSync(path.join(installDir, MANAGED_MARKER_FILE)), true, 'install must write .bimo-managed.json');

  // 4. Doctor passes once installed
  const healthyDocRes = runCli(['doctor', '--skip-cli-checks', '--skip-codex'], isoEnv);
  assert.equal(healthyDocRes.status, 0, `doctor failed after install: ${healthyDocRes.stdout}`);

  // 4b. P1-2: Codex-only doctor (--skip-agy) succeeds even when Antigravity plugin dir does not exist
  const codexOnlyCache = path.join(codexCacheDir, '1.2.3');
  fs.cpSync(PLUGIN_SRC, codexOnlyCache, { recursive: true });
  const codexOnlyEnv = {
    ...isoEnv,
    BIMO_INSTALL_DIR: path.join(tmpRoot, 'absent-agy-plugins', 'bimo'),
  };
  const codexOnlyDoc = runCli(['doctor', '--skip-agy', '--skip-cli-checks'], codexOnlyEnv);
  assert.equal(codexOnlyDoc.status, 0, `Codex-only doctor failed: ${codexOnlyDoc.stdout}\n${codexOnlyDoc.stderr}`);
  assert.ok(codexOnlyDoc.stdout.includes('Codex MCP'), 'Codex-only doctor must probe Codex MCP');

  // 5. SHA-256 checksum & release zip archive verification: pass & reject tampered artifacts
  const distDir = path.join(installDir, 'dist');
  const hServer = computeSha256(path.join(distDir, 'server.cjs'));
  const hApp = computeSha256(path.join(distDir, 'app.html'));
  const goodSums = `${hServer} *server.cjs\n${hApp} *app.html\n`;
  assert.equal(verifySha256Sums(distDir, goodSums), true);
  assert.throws(
    () => verifySha256Sums(distDir, `${'0'.repeat(64)} *server.cjs\n${hApp} *app.html\n`),
    /SHA-256 checksum mismatch/,
  );
  const dummyZip = path.join(tmpRoot, 'bimo-v1.2.3.zip');
  fs.writeFileSync(dummyZip, 'dummy-zip-archive-bytes', 'utf8');
  const hZip = computeSha256(dummyZip);
  assert.equal(verifyArchiveSha256(dummyZip, `${hZip} *bimo-v1.2.3.zip\n`), true);
  assert.throws(
    () => verifyArchiveSha256(dummyZip, `${'0'.repeat(64)} *bimo-v1.2.3.zip\n`),
    /SHA-256 checksum mismatch/,
  );

  // 6. Upgrade / overwrite creates backup with meta.json; rollback restores marker & contents
  const markerPath = path.join(installDir, 'plugin.json');
  const prevManifest = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  prevManifest.version = '1.2.0-prev';
  fs.writeFileSync(markerPath, JSON.stringify(prevManifest, null, 2), 'utf8');

  process.env.BIMO_INSTALL_DIR = installDir;
  process.env.BIMO_BACKUPS_DIR = backupsDir;
  process.env.BIMO_CODEX_CACHE_DIR = codexCacheDir;

  // 5b. P0-2: Ownership & unsafe target guards
  assert.throws(() => assertSafeInstallTarget(os.homedir(), backupsDir), UnsafePathError);
  assert.throws(() => assertSafeInstallTarget(path.parse(tmpRoot).root, backupsDir), UnsafePathError);
  assert.throws(() => assertSafeInstallTarget(backupsDir, backupsDir), UnsafePathError);

  const unmanagedDir = path.join(tmpRoot, 'unmanaged-dir');
  fs.mkdirSync(unmanagedDir, { recursive: true });
  fs.writeFileSync(path.join(unmanagedDir, 'user-secret.txt'), 'do not delete', 'utf8');
  process.env.BIMO_INSTALL_DIR = unmanagedDir;
  assert.throws(() => safeUninstallPluginFiles(), UnsafePathError);
  assert.equal(fs.existsSync(path.join(unmanagedDir, 'user-secret.txt')), true);
  process.env.BIMO_INSTALL_DIR = installDir;

  installPluginFiles({ codexMeta: { codexInstalled: false, codexVersion: null } });

  const latestBackup = getLatestBackup();
  assert.ok(latestBackup, 'Expected backup snapshot after upgrade');
  assert.ok(fs.existsSync(path.join(latestBackup, 'meta.json')), 'Expected meta.json in backup snapshot');
  assert.equal(
    JSON.parse(fs.readFileSync(markerPath, 'utf8')).version,
    JSON.parse(fs.readFileSync(path.join(PLUGIN_SRC, 'plugin.json'), 'utf8')).version,
  );

  // 7. Manual CLI rollback restores 1.2.0-prev snapshot
  const rollbackRes = runCli(['rollback', '--skip-codex'], isoEnv);
  assert.equal(rollbackRes.status, 0, `rollback failed: ${rollbackRes.stderr}`);
  assert.equal(JSON.parse(fs.readFileSync(markerPath, 'utf8')).version, '1.2.0-prev');

  // 8. Programmatic restoreBackup + ownership-guarded uninstall preserves unrelated user files
  restoreBackup(latestBackup);
  const strayUserFile = path.join(installDir, 'custom-user-note.txt');
  fs.writeFileSync(strayUserFile, 'keep-me', 'utf8');
  const uninstallRes = runCli(['uninstall', '--skip-codex', '--skip-cli-checks'], isoEnv);
  assert.equal(uninstallRes.status, 0, `uninstall failed: ${uninstallRes.stderr}`);
  assert.equal(fs.existsSync(path.join(installDir, 'dist', 'server.cjs')), false, 'uninstall must remove managed files');
  assert.equal(fs.existsSync(path.join(installDir, MANAGED_MARKER_FILE)), false, 'uninstall must remove ownership marker');
  assert.equal(fs.existsSync(strayUserFile), true, 'uninstall must preserve unrelated user files');
  fs.rmSync(installDir, { recursive: true, force: true });

  // 9. CLI rollback recovers cleanly after uninstall as well
  const recoverRes = runCli(['rollback', '--skip-codex'], isoEnv);
  assert.equal(recoverRes.status, 0);
  verifyInstalledFiles(installDir);

  // 10. Codex AGENTS.md managed routing block sync/remove preserves existing user rules
  const mockCodexHome = path.join(tmpRoot, 'codex-home-agents');
  fs.mkdirSync(mockCodexHome, { recursive: true });
  const userRules = '# User Custom Codex Rules\n1. Never flatter the user.\n2. Check logic flaws.\n';
  const agentsFile = path.join(mockCodexHome, 'AGENTS.md');
  fs.writeFileSync(agentsFile, userRules, 'utf8');
  syncCodexAgentsRule(mockCodexHome);
  syncCodexAgentsRule(mockCodexHome); // idempotent repeat sync
  const afterSync = fs.readFileSync(agentsFile, 'utf8');
  assert.ok(afterSync.includes('Never flatter the user.'), 'User AGENTS.md rules must remain intact');
  assert.equal(afterSync.match(/BIMO_ROUTING_START/g)?.length, 1, 'Managed block must not duplicate on re-sync');
  assert.ok(afterSync.includes('mustDelegate: true'), 'Managed block must include active routing directive');
  assert.ok(afterSync.includes('mcp__bimo__get_active_config'), 'Managed block must reference mcp__bimo__get_active_config');
  assert.ok(afterSync.includes('Active 强制全量路由'), 'Managed block must use Chinese-first active routing directive');
  assert.ok(
    afterSync.indexOf('BIMO_ROUTING_START') < afterSync.indexOf('Never flatter the user.'),
    'Managed block must be placed at the top of AGENTS.md ahead of existing user rules',
  );
  assert.equal(removeCodexAgentsRule(mockCodexHome), true);
  const afterRemove = fs.readFileSync(agentsFile, 'utf8');
  assert.ok(afterRemove.includes('Never flatter the user.'), 'User AGENTS.md rules must remain after removal');
  assert.ok(!afterRemove.includes('BIMO_ROUTING_START'), 'Managed block must be cleanly removed');

  console.log('[PASS] Isolated Windows CLI install, SHA-256 verify, backup, rollback, and uninstall lifecycle tests');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
