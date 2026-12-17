#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RollbackFailedError,
  getInstallDir,
  getLatestBackup,
  installPluginFiles,
  readBackupMeta,
  restoreBackup,
  verifySha256Sums,
} from '../scripts/install-plugin.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

export const EXIT_OK = 0;
export const EXIT_FATAL = 1;
export const EXIT_PARTIAL = 2;
export const EXIT_MISSING_DEP = 3;
export const EXIT_AUTH_REQUIRED = 4;
export const EXIT_ROLLBACK_FAILED = 5;

const MIN_NODE_MAJOR = 20;
const MIN_AGY_VERSION = '1.5.22';
const WIN_SANDBOX_MIN_BUILD = 26100;

function quoteWinCmdArg(arg) {
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

function runCommand(bin, args, timeoutMs = 20_000) {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  if (isWinCmd) {
    const cmdLine = [quoteWinCmdArg(bin), ...args.map(quoteWinCmdArg)].join(' ');
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(bin, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
}

function compareSemver(a, b) {
  const parse = (v) =>
    String(v || '0.0.0')
      .replace(/^[^0-9]*/, '')
      .split('.')
      .slice(0, 3)
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) > (pb[i] ?? 0)) return 1;
    if ((pa[i] ?? 0) < (pb[i] ?? 0)) return -1;
  }
  return 0;
}

function readInstalledPluginVersion() {
  try {
    const p = path.join(getInstallDir(), 'plugin.json');
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (typeof parsed.version === 'string') return parsed.version;
    }
  } catch {
    // ignore
  }
  return null;
}

function findBinary(name) {
  const candidates = [];
  if (process.platform === 'win32') {
    const whereRes = spawnSync('where.exe', [name], { encoding: 'utf8', windowsHide: true });
    if (whereRes.status === 0 && whereRes.stdout) {
      candidates.push(...whereRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    }
    if (name === 'codex') {
      const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
      candidates.push(path.join(appData, 'npm', 'codex.cmd'));
      candidates.push(path.join(appData, 'npm', 'codex.exe'));
    } else if (name === 'agy') {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
    }
  } else {
    const whichRes = spawnSync('which', [name], { encoding: 'utf8' });
    if (whichRes.status === 0 && whichRes.stdout) {
      candidates.push(...whichRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    }
  }

  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      if (process.platform === 'win32' && /\.(cmd|bat|exe)$/i.test(p)) return p;
      if (process.platform !== 'win32') return p;
    }
  }
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function probeWindowsSandbox() {
  if (process.platform !== 'win32') {
    return { status: 'non_windows', build: null, ubr: null, displayVersion: null, detail: `OS=${process.platform}` };
  }
  const queryReg = (name) => {
    const res = spawnSync(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', name],
      { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
    );
    if (res.status !== 0 || !res.stdout) return null;
    const line = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith(name));
    if (!line) return null;
    const parts = line.split(/\s+/);
    return parts[parts.length - 1] ?? null;
  };
  let build = null;
  const rawBuild = queryReg('CurrentBuildNumber');
  if (rawBuild && /^\d+$/.test(rawBuild)) build = Number(rawBuild);
  if (build === null) {
    const rel = os.release().split('.')[2];
    if (rel && /^\d+$/.test(rel)) build = Number(rel);
  }
  const rawUbr = queryReg('UBR');
  const ubr = rawUbr
    ? rawUbr.startsWith('0x')
      ? Number.parseInt(rawUbr, 16)
      : Number(rawUbr)
    : null;
  const displayVersion = queryReg('DisplayVersion');

  if (build === null) {
    return {
      status: 'needs_update_check',
      build: null,
      ubr,
      displayVersion,
      detail: 'Could not determine Windows build number; agy --sandbox requires Windows 11 24H2 (26100+) with Aug 2026+ update.',
    };
  }
  if (build < WIN_SANDBOX_MIN_BUILD) {
    return {
      status: 'unsupported',
      build,
      ubr,
      displayVersion,
      detail: `Windows build ${build}${displayVersion ? ` (${displayVersion})` : ''} < ${WIN_SANDBOX_MIN_BUILD}: agy --sandbox OS isolation is inactive.`,
    };
  }
  if (build === WIN_SANDBOX_MIN_BUILD) {
    return {
      status: 'needs_update_check',
      build,
      ubr,
      displayVersion,
      detail: `Windows 11 24H2 (build ${build}${Number.isFinite(ubr) ? `.${ubr}` : ''}): native agy --sandbox also requires the Aug 2026+ Windows update.`,
    };
  }
  return {
    status: 'supported',
    build,
    ubr,
    displayVersion,
    detail: `Windows build ${build}${displayVersion ? ` (${displayVersion})` : ''}${Number.isFinite(ubr) ? `.${ubr}` : ''} meets Windows 11 24H2+ requirement.`,
  };
}

function probeMcpServer(serverCjsPath) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [serverCjsPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdoutBuf = '';
    let settled = false;
    const expectedTools = new Set([
      'open_panel',
      'run_orchestration',
      'get_active_config',
      'invoke_single_model',
      'app_get_history',
      'app_clear_history',
    ]);

    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ ok, detail });
    };

    const timer = setTimeout(() => {
      finish(false, 'Timed out waiting for MCP server tools/list response');
    }, 8000);

    child.on('error', (err) => finish(false, err.message));
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1 && msg.result) {
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
            );
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
            );
          } else if (msg.id === 2 && msg.result?.tools) {
            const names = new Set(msg.result.tools.map((t) => t.name));
            const missing = [...expectedTools].filter((t) => !names.has(t));
            if (missing.length > 0) {
              finish(false, `Missing expected tools: ${missing.join(', ')}`);
            } else {
              finish(true, `Verified ${names.size} MCP tools via stdio`);
            }
          }
        } catch {
          // ignore non-JSON lines
        }
      }
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'bimo-doctor', version: '1.2.2' },
        },
      })}\n`,
    );
  });
}

function probeCodexAuth(codexPath) {
  return new Promise((resolve) => {
    if (!codexPath) {
      resolve({ status: 'not_installed', authMode: null, detail: 'codex CLI not found' });
      return;
    }

    // Use official `codex login status` CLI subcommand rather than reading ~/.codex/auth.json
    const loginRes = runCommand(codexPath, ['login', 'status'], 6000);
    const statusOutput = `${loginRes.stdout || ''}\n${loginRes.stderr || ''}`.trim();
    if (loginRes.status !== 0) {
      resolve({
        status: 'unauthenticated',
        authMode: null,
        detail: statusOutput || 'Not signed in (run: codex login)',
      });
      return;
    }

    const authMode = /ChatGPT/i.test(statusOutput)
      ? 'chatgpt'
      : /API\s*key/i.test(statusOutput)
        ? 'api_key'
        : 'unknown';

    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(codexPath);
    const child = isWinCmd
      ? spawn(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', `"${quoteWinCmdArg(codexPath)} app-server"`],
          {
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: true,
          },
        )
      : spawn(codexPath, ['app-server'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

    let buf = '';
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve(res);
    };

    const timer = setTimeout(() => {
      finish({
        status: 'ok',
        authMode,
        planType: null,
        detail: `${statusOutput.split(/\r?\n/)[0]} (rateLimits timed out)`,
      });
    }, 6000);

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })}\n`,
            );
          } else if (msg.id === 2) {
            if (msg.error) {
              finish({
                status: 'unauthenticated',
                authMode,
                detail: msg.error.message || 'Not signed in (run: codex login)',
              });
            } else {
              const plan = msg.result?.rateLimits?.planType ?? 'unknown';
              finish({
                status: 'ok',
                authMode: authMode !== 'unknown' ? authMode : plan === 'api' ? 'api_key' : 'chatgpt',
                planType: plan,
                detail: `planType=${plan}`,
              });
            }
          }
        } catch {
          // ignore
        }
      }
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'bimo-doctor', version: '1.2.2' } },
      })}\n`,
    );
  });
}

function probeAgyAuth(agyPath) {
  if (!agyPath) {
    return { status: 'not_installed', detail: 'agy CLI not found' };
  }
  const res = runCommand(agyPath, ['usage', '--output-format', 'json'], 12_000);
  if (res.status !== 0 && !res.stdout) {
    return { status: 'warn', detail: (res.stderr || `exit ${res.status}`).trim().slice(0, 120) };
  }
  try {
    const parsed = JSON.parse((res.stdout || '').trim());
    const status = String(parsed.status || '').toUpperCase();
    if (status === 'SUCCESS') {
      const groups = parsed.command?.data?.groups;
      return {
        status: 'ok',
        detail: `Signed in (${Array.isArray(groups) ? groups.length : 0} quota groups available)`,
      };
    }
    return { status: 'unauthenticated', detail: parsed.error || `status=${status}` };
  } catch {
    return { status: 'warn', detail: 'Could not parse agy usage JSON output' };
  }
}

function detectCodexPluginMeta(codexPath) {
  if (!codexPath) return { codexInstalled: false, codexVersion: null };
  const listRes = runCommand(codexPath, ['plugin', 'list'], 10_000);
  const installed = listRes.status === 0 && /\bbimo\b/i.test(listRes.stdout || '');
  const verMatch = (listRes.stdout || '').match(/\bbimo[^\r\n]*?(\d+\.\d+\.\d+)/i);
  return {
    codexInstalled: installed,
    codexVersion: verMatch ? verMatch[1] : null,
  };
}

async function runDoctor(options = {}) {
  const {
    ciMode = false,
    repoMode = false,
    skipCodex = false,
    skipAgy = false,
    skipCliChecks = false,
  } = options;
  let hasFatal = false;
  let hasMissingDep = false;
  let needsAuth = false;

  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor >= MIN_NODE_MAJOR) {
    console.log(`[OK]   Node.js ${process.version}`);
  } else {
    console.log(`[FAIL] Node.js ${process.version} (requires >= ${MIN_NODE_MAJOR}.0.0)`);
    hasMissingDep = true;
  }

  const installDir = getInstallDir();
  const repoServer = path.join(ROOT, 'plugins', 'bimo', 'dist', 'server.cjs');
  const installedServer = path.join(installDir, 'dist', 'server.cjs');
  const probeTarget = ciMode || repoMode ? repoServer : installedServer;

  if (fs.existsSync(probeTarget)) {
    const mcpRes = await probeMcpServer(probeTarget);
    if (mcpRes.ok) {
      console.log(`[OK]   MCP Server (${mcpRes.detail})`);
    } else {
      console.log(`[FAIL] MCP Server (${mcpRes.detail})`);
      hasFatal = true;
    }
  } else {
    console.log(
      ciMode || repoMode
        ? '[FAIL] Built repo server.cjs not found. Run: npm run build'
        : `[FAIL] Installed plugin server.cjs not found at ${installedServer}. Run: node bin/bimo.mjs install`,
    );
    hasFatal = true;
  }

  if (ciMode) {
    console.log('[INFO] CI mode: skipping live Codex/Antigravity user login & Windows registry checks');
    if (hasMissingDep) return EXIT_MISSING_DEP;
    return hasFatal ? EXIT_FATAL : EXIT_OK;
  }

  const winSandbox = probeWindowsSandbox();
  if (winSandbox.status === 'supported') {
    console.log(`[OK]   Windows Terminal Sandbox (${winSandbox.detail})`);
  } else if (winSandbox.status === 'needs_update_check') {
    console.log(`[WARN] Windows Terminal Sandbox (${winSandbox.detail})`);
  } else if (winSandbox.status === 'unsupported') {
    console.log(`[WARN] Windows Terminal Sandbox (${winSandbox.detail})`);
  } else {
    console.log(`[INFO] OS: ${winSandbox.detail}`);
  }

  if (!skipCodex && !skipCliChecks) {
    const codexPath = findBinary('codex');
    if (codexPath) {
      const ver = runCommand(codexPath, ['--version'], 6000);
      console.log(`[OK]   codex CLI ${(ver.stdout || '').trim() || 'installed'}`);
      const auth = await probeCodexAuth(codexPath);
      if (auth.status === 'ok') {
        console.log(`[OK]   Codex auth (${auth.detail}, mode=${auth.authMode})`);
        if (auth.authMode === 'api_key' || auth.planType === 'api') {
          console.log(
            '[WARN] Codex is authenticated via API key (pay-as-you-go billing). Run `codex login` with ChatGPT Plus if you intend subscription billing.',
          );
        }
      } else if (auth.status === 'unauthenticated') {
        console.log(`[WARN] Codex auth required: ${auth.detail}`);
        needsAuth = true;
      } else {
        console.log(`[WARN] Codex auth: ${auth.detail}`);
      }
    } else {
      console.log('[FAIL] codex CLI not found (install: npm i -g @openai/codex)');
      hasMissingDep = true;
    }
  }

  if (!skipAgy && !skipCliChecks) {
    const agyPath = findBinary('agy');
    if (agyPath) {
      const verOut = (runCommand(agyPath, ['--version'], 6000).stdout || '').trim();
      const verNum = verOut.match(/\d+\.\d+\.\d+/)?.[0] || verOut;
      if (verNum && compareSemver(verNum, MIN_AGY_VERSION) < 0) {
        console.log(
          `[FAIL] agy CLI ${verNum} is older than minimum required ${MIN_AGY_VERSION} (run: agy update)`,
        );
        hasMissingDep = true;
      } else {
        console.log(`[OK]   agy CLI ${verNum || 'installed'} (>= ${MIN_AGY_VERSION})`);
      }
      const auth = probeAgyAuth(agyPath);
      if (auth.status === 'ok') {
        console.log(`[OK]   Antigravity auth (${auth.detail})`);
      } else if (auth.status === 'unauthenticated') {
        console.log(`[WARN] Antigravity auth required: ${auth.detail}`);
        needsAuth = true;
      } else {
        console.log(`[WARN] Antigravity auth: ${auth.detail}`);
      }
    } else {
      console.log('[FAIL] agy CLI not found (see https://antigravity.google/docs/cli)');
      hasMissingDep = true;
    }
  }

  if (!skipAgy) {
    if (fs.existsSync(installDir)) {
      console.log(`[OK]   Antigravity local plugin present (${readInstalledPluginVersion() || 'unknown'})`);
    } else {
      console.log('[FAIL] Antigravity local plugin not installed');
      hasFatal = true;
    }
  }

  if (hasMissingDep) return EXIT_MISSING_DEP;
  if (hasFatal) return EXIT_FATAL;
  if (needsAuth) return EXIT_AUTH_REQUIRED;
  return EXIT_OK;
}

async function fetchLatestRelease(explicitTag) {
  const url = explicitTag
    ? `https://api.github.com/repos/XShuyeX/BiMo/releases/tags/${encodeURIComponent(explicitTag)}`
    : 'https://api.github.com/repos/XShuyeX/BiMo/releases';
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'bimo-cli/1.2.2',
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub Releases API HTTP ${res.status}`);
  }
  const payload = await res.json();
  return Array.isArray(payload) ? payload[0] : payload;
}

async function downloadReleaseSourceCopy(release) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-release-'));
  const pluginCopy = path.join(tmpDir, 'bimo');
  fs.cpSync(path.join(ROOT, 'plugins', 'bimo'), pluginCopy, { recursive: true });
  const distDir = path.join(pluginCopy, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const findAssetUrl = (name) => assets.find((a) => a.name === name)?.browser_download_url;
  const sumsUrl = findAssetUrl('SHA256SUMS.txt');
  const serverUrl = findAssetUrl('server.cjs');
  const appUrl = findAssetUrl('app.html');
  if (!sumsUrl || !serverUrl || !appUrl) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`Release ${release?.tag_name} is missing server.cjs, app.html, or SHA256SUMS.txt`);
  }

  const downloadText = async (u) => {
    const r = await fetch(u, { headers: { 'User-Agent': 'bimo-cli/1.2.2' } });
    if (!r.ok) throw new Error(`Download failed (${r.status}): ${u}`);
    return r.text();
  };
  const downloadBytes = async (u) => {
    const r = await fetch(u, { headers: { 'User-Agent': 'bimo-cli/1.2.2' } });
    if (!r.ok) throw new Error(`Download failed (${r.status}): ${u}`);
    return Buffer.from(await r.arrayBuffer());
  };

  const sumsText = await downloadText(sumsUrl);
  fs.writeFileSync(path.join(distDir, 'server.cjs'), await downloadBytes(serverUrl));
  fs.writeFileSync(path.join(distDir, 'app.html'), await downloadBytes(appUrl));
  verifySha256Sums(distDir, sumsText);

  const ver = String(release.tag_name || '').replace(/^v/, '');
  if (ver) {
    for (const relManifest of ['plugin.json', path.join('.codex-plugin', 'plugin.json')]) {
      const mPath = path.join(pluginCopy, relManifest);
      if (fs.existsSync(mPath)) {
        const parsed = JSON.parse(fs.readFileSync(mPath, 'utf8'));
        parsed.version = ver;
        fs.writeFileSync(mPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
      }
    }
  }
  return { tmpDir, pluginCopy };
}

function getArgValue(argv, flagName) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flagName && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(`${flagName}=`)) return argv[i].slice(flagName.length + 1);
  }
  return null;
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv.find((a) => !a.startsWith('-')) || 'help';
  const flags = new Set(argv.filter((a) => a.startsWith('-')));

  if (cmd === 'help' || flags.has('--help') || flags.has('-h')) {
    console.log(`BiMo Windows CLI (v1.2.2 Beta)
Usage:
  bimo install  [--remove-legacy] [--skip-codex] [--skip-agy]
  bimo update   [--offline] [--from-release] [--version <tag>] [--remove-legacy] [--skip-codex] [--skip-agy]
  bimo rollback [--skip-codex]
  bimo uninstall [--skip-codex] [--skip-agy]
  bimo doctor   [--ci] [--repo] [--skip-codex] [--skip-agy]

Exit codes:
  0  All requested hosts & checks passed
  1  Installation or MCP probe failed
  2  Partial success (e.g. one host failed/locked)
  3  Missing required dependency (Node < 20, missing CLI, AGY < 1.5.22)
  4  Installed cleanly, awaiting CLI authentication
  5  Installation failed and automatic rollback also failed`);
    process.exit(EXIT_OK);
  }

  const skipCodex = flags.has('--skip-codex');
  const skipAgy = flags.has('--skip-agy');
  const skipCliChecks = flags.has('--skip-cli-checks');

  if (cmd === 'doctor') {
    const code = await runDoctor({
      ciMode: flags.has('--ci'),
      repoMode: flags.has('--repo'),
      skipCodex,
      skipAgy,
      skipCliChecks,
    });
    process.exit(code);
  }

  if (cmd === 'rollback') {
    const latest = getLatestBackup();
    if (!latest) {
      console.error('[rollback] No BiMo backup found.');
      process.exit(EXIT_FATAL);
    }
    let meta = null;
    try {
      const res = restoreBackup(latest);
      meta = res.meta;
      console.log(`[rollback] Restored Antigravity plugin from ${latest} -> ${res.installDir}`);
    } catch (err) {
      console.error('[rollback] Antigravity restore failed:', err instanceof Error ? err.message : String(err));
      process.exit(EXIT_ROLLBACK_FAILED);
    }

    if (!skipCodex && meta?.codexInstalled) {
      const codexPath = findBinary('codex');
      if (codexPath) {
        const res = runCommand(codexPath, ['plugin', 'add', 'bimo@bimo'], 30_000);
        if (res.status === 0) {
          console.log('[rollback] Reconciled Codex plugin bimo@bimo.');
        } else {
          console.error('[rollback] Antigravity restored, but Codex reconciliation hit a lock/error. Close Codex Desktop and run `codex plugin add bimo@bimo`.');
          process.exit(EXIT_PARTIAL);
        }
      }
    }
    process.exit(EXIT_OK);
  }

  if (cmd === 'uninstall') {
    const installDir = getInstallDir();
    let agyFailed = false;
    let codexFailed = false;
    if (!skipAgy && fs.existsSync(installDir)) {
      try {
        fs.rmSync(installDir, { recursive: true, force: true });
        console.log(`[uninstall] Removed Antigravity plugin: ${installDir}`);
      } catch (err) {
        console.error('[uninstall] Failed removing Antigravity plugin:', err instanceof Error ? err.message : String(err));
        agyFailed = true;
      }
    }
    if (!skipCodex && !skipCliChecks) {
      const codexPath = findBinary('codex');
      if (codexPath) {
        const res = runCommand(codexPath, ['plugin', 'remove', 'bimo@bimo'], 15_000);
        if (res.status === 0) {
          console.log('[uninstall] Removed Codex plugin bimo@bimo');
        } else {
          console.log(
            '[warn] Could not remove Codex plugin cleanly (if Codex Desktop is open, close it and retry `codex plugin remove bimo@bimo`).',
          );
          codexFailed = true;
        }
      }
    }
    if (agyFailed && codexFailed) process.exit(EXIT_FATAL);
    if (agyFailed || codexFailed) process.exit(EXIT_PARTIAL);
    process.exit(EXIT_OK);
  }

  if (cmd === 'install' || cmd === 'update') {
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    if (nodeMajor < MIN_NODE_MAJOR) {
      console.error(`[error] Node.js >= ${MIN_NODE_MAJOR}.0.0 is required (found ${process.version}).`);
      process.exit(EXIT_MISSING_DEP);
    }

    const codexPath = skipCodex || skipCliChecks ? null : findBinary('codex');
    const agyPath = skipAgy || skipCliChecks ? null : findBinary('agy');

    if (agyPath) {
      const verOut = (runCommand(agyPath, ['--version'], 6000).stdout || '').trim();
      const verNum = verOut.match(/\d+\.\d+\.\d+/)?.[0] || '';
      if (verNum && compareSemver(verNum, MIN_AGY_VERSION) < 0) {
        console.error(`[error] agy CLI ${verNum} < required minimum ${MIN_AGY_VERSION}. Run \`agy update\` first.`);
        process.exit(EXIT_MISSING_DEP);
      }
    }

    let sourceDir = undefined;
    let releaseTmpDir = null;
    if (cmd === 'update' && !flags.has('--offline')) {
      const explicitTag = getArgValue(argv, '--version');
      try {
        const latestRel = await fetchLatestRelease(explicitTag || undefined);
        const remoteVer = String(latestRel?.tag_name || '').replace(/^v/, '');
        const localVer = readInstalledPluginVersion() || '0.0.0';
        console.log(`[update] Remote release: ${latestRel?.tag_name || 'unknown'} | Local installed: v${localVer}`);
        if (flags.has('--from-release') || explicitTag) {
          const downloaded = await downloadReleaseSourceCopy(latestRel);
          releaseTmpDir = downloaded.tmpDir;
          sourceDir = downloaded.pluginCopy;
          console.log(`[update] Downloaded and verified SHA-256 checksums for ${latestRel.tag_name}.`);
        }
      } catch (err) {
        console.log(`[warn] Release check/download skipped: ${err instanceof Error ? err.message : String(err)}`);
        if (flags.has('--from-release') || getArgValue(argv, '--version')) {
          process.exit(EXIT_FATAL);
        }
      }
    }

    const codexBefore = detectCodexPluginMeta(codexPath);
    let agyOk = skipAgy;
    let agyErr = false;
    let codexOk = skipCodex;
    let codexErr = false;
    let lastBackupDir = null;

    try {
      if (!skipAgy) {
        const res = installPluginFiles({
          sourceDir,
          removeLegacy: flags.has('--remove-legacy'),
          codexMeta: codexBefore,
        });
        lastBackupDir = res.backupDir;
        console.log(`[${cmd}] Antigravity plugin ready: ${res.installDir}`);
        if (res.backupDir) {
          console.log(`[${cmd}] Backup created: ${res.backupDir}`);
        }
        if (agyPath) {
          const vRes = runCommand(agyPath, ['plugin', 'validate', '--strict', res.installDir], 15_000);
          if (vRes.status === 0) {
            console.log('[ok] Antigravity strict plugin validation passed.');
            agyOk = true;
          } else {
            console.error('[fail] Antigravity strict validation failed:', (vRes.stderr || vRes.stdout || '').trim());
            agyErr = true;
            if (lastBackupDir) {
              try {
                restoreBackup(lastBackupDir);
                console.error(`[${cmd}] Rolled back Antigravity plugin after strict validation failure.`);
              } catch (rbErr) {
                throw new RollbackFailedError('Validation rollback failed', rbErr);
              }
            }
          }
        } else if (skipCliChecks) {
          console.log('[ok] Antigravity plugin files installed (--skip-cli-checks).');
          agyOk = true;
        } else {
          console.log('[warn] agy CLI missing; Antigravity files installed but unvalidated.');
        }
      }
    } catch (err) {
      if (err instanceof RollbackFailedError) {
        console.error('[fatal]', err.message);
        if (releaseTmpDir) fs.rmSync(releaseTmpDir, { recursive: true, force: true });
        process.exit(EXIT_ROLLBACK_FAILED);
      }
      console.error(`[fail] Antigravity ${cmd} failed:`, err instanceof Error ? err.message : String(err));
      agyErr = true;
    } finally {
      if (releaseTmpDir && fs.existsSync(releaseTmpDir)) {
        fs.rmSync(releaseTmpDir, { recursive: true, force: true });
      }
    }

    if (!skipCodex && !skipCliChecks) {
      if (codexPath) {
        const mktRes = runCommand(codexPath, ['plugin', 'marketplace', 'add', 'XShuyeX/BiMo'], 30_000);
        if (mktRes.status !== 0) {
          console.log('[fail] codex plugin marketplace add:', (mktRes.stderr || mktRes.stdout || '').trim());
          codexErr = true;
        } else {
          const addRes = runCommand(codexPath, ['plugin', 'add', 'bimo@bimo'], 30_000);
          if (addRes.status === 0) {
            console.log('[ok] Codex plugin bimo@bimo installed.');
            codexOk = true;
          } else {
            console.error(
              '[fail] Codex plugin registration failed (close Codex Desktop if open, or run `codex plugin add bimo@bimo`):',
              (addRes.stderr || addRes.stdout || '').trim(),
            );
            codexErr = true;
          }
        }
      } else {
        console.error('[fail] codex CLI not found (install: npm i -g @openai/codex).');
        codexErr = true;
      }
    }

    const diagCode = await runDoctor({ skipCodex, skipAgy, skipCliChecks });

    if (agyErr && codexErr) process.exit(EXIT_FATAL);
    if (agyErr || codexErr) {
      // If Codex failed after Antigravity succeeded during update, keep exact partial code
      process.exit(EXIT_PARTIAL);
    }
    if (!skipCliChecks && ((!skipAgy && !agyPath) || (!skipCodex && !codexPath))) {
      process.exit(EXIT_MISSING_DEP);
    }
    if (diagCode !== EXIT_OK) {
      process.exit(diagCode);
    }
    if (!agyOk && !codexOk) {
      process.exit(EXIT_FATAL);
    }
    process.exit(EXIT_OK);
  }

  console.error(`Unknown command: ${cmd}. Run \`bimo --help\` for usage.`);
  process.exit(EXIT_FATAL);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  main().catch((err) => {
    console.error('[bimo] CLI error:', err instanceof Error ? err.message : String(err));
    process.exit(EXIT_FATAL);
  });
}
