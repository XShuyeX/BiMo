import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeSha256,
  getLatestBackup,
  installPluginFiles,
  restoreBackup,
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
const isoEnv = {
  BIMO_INSTALL_DIR: installDir,
  BIMO_BACKUPS_DIR: backupsDir,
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

  // 4. Doctor passes once installed
  const healthyDocRes = runCli(['doctor', '--skip-cli-checks'], isoEnv);
  assert.equal(healthyDocRes.status, 0, `doctor failed after install: ${healthyDocRes.stdout}`);

  // 5. SHA-256 checksum verification: pass on real artifacts & reject tampered artifacts
  const distDir = path.join(installDir, 'dist');
  const hServer = computeSha256(path.join(distDir, 'server.cjs'));
  const hApp = computeSha256(path.join(distDir, 'app.html'));
  const goodSums = `${hServer} *server.cjs\n${hApp} *app.html\n`;
  assert.equal(verifySha256Sums(distDir, goodSums), true);
  assert.throws(
    () => verifySha256Sums(distDir, `${'0'.repeat(64)} *server.cjs\n${hApp} *app.html\n`),
    /SHA-256 checksum mismatch/,
  );

  // 6. Upgrade / overwrite creates backup with meta.json; rollback restores marker & contents
  const markerPath = path.join(installDir, 'plugin.json');
  const prevManifest = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  prevManifest.version = '1.2.0-prev';
  fs.writeFileSync(markerPath, JSON.stringify(prevManifest, null, 2), 'utf8');

  process.env.BIMO_INSTALL_DIR = installDir;
  process.env.BIMO_BACKUPS_DIR = backupsDir;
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

  // 8. Programmatic restoreBackup + uninstall lifecycle
  restoreBackup(latestBackup);
  const uninstallRes = runCli(['uninstall', '--skip-codex', '--skip-cli-checks'], isoEnv);
  assert.equal(uninstallRes.status, 0, `uninstall failed: ${uninstallRes.stderr}`);
  assert.equal(fs.existsSync(installDir), false, 'uninstall must remove isolated install directory');

  // 9. CLI rollback recovers cleanly after uninstall as well
  const recoverRes = runCli(['rollback', '--skip-codex'], isoEnv);
  assert.equal(recoverRes.status, 0);
  verifyInstalledFiles(installDir);

  console.log('[PASS] Isolated Windows CLI install, SHA-256 verify, backup, rollback, and uninstall lifecycle tests');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
