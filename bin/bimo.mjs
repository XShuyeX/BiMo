#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getLatestBackup, installPluginFiles, restoreBackup } from '../scripts/install-plugin.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const INSTALL_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'bimo');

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
          clientInfo: { name: 'bimo-doctor', version: '1.2.0' },
        },
      })}\n`,
    );
  });
}

function probeCodexAuth(codexPath) {
  return new Promise((resolve) => {
    if (!codexPath) {
      resolve({ status: 'not_installed', detail: 'codex CLI not found' });
      return;
    }

    // Check ~/.codex/auth.json mode only (never read or print secret token values)
    let authMode = null;
    try {
      const authFile = path.join(os.homedir(), '.codex', 'auth.json');
      if (fs.existsSync(authFile)) {
        const parsed = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        if (typeof parsed.auth_mode === 'string') {
          authMode = parsed.auth_mode;
        } else if (parsed.OPENAI_API_KEY) {
          authMode = 'api_key';
        }
      }
    } catch {
      // ignore
    }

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
      finish({ status: 'warn', authMode, detail: 'Timed out checking Codex rateLimits' });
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
                authMode: authMode || (plan === 'api' ? 'api_key' : 'chatgpt'),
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
        params: { clientInfo: { name: 'bimo-doctor', version: '1.2.0' } },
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

async function runDoctor(ciMode = false) {
  let hasFatal = false;
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor >= 18) {
    console.log(`[OK]   Node.js ${process.version}`);
  } else {
    console.log(`[FAIL] Node.js ${process.version} (requires >= 18)`);
    hasFatal = true;
  }

  const repoServer = path.join(ROOT, 'plugins', 'bimo', 'dist', 'server.cjs');
  const installedServer = path.join(INSTALL_DIR, 'dist', 'server.cjs');
  const probeTarget = ciMode
    ? repoServer
    : fs.existsSync(installedServer)
      ? installedServer
      : repoServer;

  if (fs.existsSync(probeTarget)) {
    const mcpRes = await probeMcpServer(probeTarget);
    if (mcpRes.ok) {
      console.log(`[OK]   MCP Server (${mcpRes.detail})`);
    } else {
      console.log(`[FAIL] MCP Server (${mcpRes.detail})`);
      hasFatal = true;
    }
  } else {
    console.log('[FAIL] Built server.cjs not found. Run: npm run build');
    hasFatal = true;
  }

  if (ciMode) {
    console.log('[INFO] CI mode: skipping live Codex/Antigravity user login checks');
    return hasFatal ? 1 : 0;
  }

  const codexPath = findBinary('codex');
  if (codexPath) {
    const ver = runCommand(codexPath, ['--version'], 6000);
    console.log(`[OK]   codex CLI ${(ver.stdout || '').trim() || 'installed'}`);
    const auth = await probeCodexAuth(codexPath);
    if (auth.status === 'ok') {
      console.log(`[OK]   Codex auth (${auth.detail}, mode=${auth.authMode})`);
      if (auth.authMode === 'api_key' || auth.planType === 'api') {
        console.log(
          '[WARN] Codex appears to use API key authentication (pay-as-you-go billing). Use `codex login` with ChatGPT Plus if you intend subscription billing.',
        );
      }
    } else {
      console.log(`[WARN] Codex auth: ${auth.detail}`);
    }
  } else {
    console.log('[WARN] codex CLI not found (install: npm i -g @openai/codex)');
  }

  const agyPath = findBinary('agy');
  if (agyPath) {
    const ver = runCommand(agyPath, ['--version'], 6000);
    console.log(`[OK]   agy CLI ${(ver.stdout || '').trim() || 'installed'}`);
    const auth = probeAgyAuth(agyPath);
    if (auth.status === 'ok') {
      console.log(`[OK]   Antigravity auth (${auth.detail})`);
    } else {
      console.log(`[WARN] Antigravity auth: ${auth.detail}`);
    }
  } else {
    console.log('[WARN] agy CLI not found (see https://antigravity.google/docs/cli)');
  }

  if (fs.existsSync(INSTALL_DIR)) {
    console.log('[OK]   Antigravity local plugin directory present');
  } else {
    console.log('[WARN] Antigravity local plugin not installed yet (run: node bin/bimo.mjs install)');
  }

  return hasFatal ? 1 : 0;
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv.find((a) => !a.startsWith('-')) || 'help';
  const flags = new Set(argv.filter((a) => a.startsWith('-')));

  if (cmd === 'help' || flags.has('--help') || flags.has('-h')) {
    console.log(`BiMo Windows CLI (v1.2.0 Beta)
Usage:
  bimo install [--remove-legacy] [--skip-codex] [--skip-agy]
  bimo update  [--remove-legacy] [--skip-codex] [--skip-agy]
  bimo rollback
  bimo uninstall [--skip-codex] [--skip-agy]
  bimo doctor [--ci]`);
    process.exit(0);
  }

  if (cmd === 'doctor') {
    const code = await runDoctor(flags.has('--ci'));
    process.exit(code);
  }

  if (cmd === 'rollback') {
    const latest = getLatestBackup();
    const restored = restoreBackup(latest);
    console.log(`[rollback] Restored backup ${latest} -> ${restored}`);
    process.exit(0);
  }

  if (cmd === 'uninstall') {
    if (!flags.has('--skip-agy') && fs.existsSync(INSTALL_DIR)) {
      fs.rmSync(INSTALL_DIR, { recursive: true, force: true });
      console.log(`[uninstall] Removed Antigravity plugin: ${INSTALL_DIR}`);
    }
    if (!flags.has('--skip-codex')) {
      const codexPath = findBinary('codex');
      if (codexPath) {
        const res = runCommand(codexPath, ['plugin', 'remove', 'bimo@bimo'], 15_000);
        if (res.status === 0) {
          console.log('[uninstall] Removed Codex plugin bimo@bimo');
        } else {
          console.log(
            '[warn] Could not remove Codex plugin cleanly (if Codex Desktop is open, close it and retry `codex plugin remove bimo@bimo`).',
          );
        }
      }
    }
    process.exit(0);
  }

  if (cmd === 'install' || cmd === 'update') {
    const nodeMajor = Number(process.versions.node.split('.')[0]);
    if (nodeMajor < 18) {
      console.error(`[error] Node.js >= 18 is required (found ${process.version}).`);
      process.exit(1);
    }

    if (!flags.has('--skip-agy')) {
      const res = installPluginFiles({ removeLegacy: flags.has('--remove-legacy') });
      console.log(`[${cmd}] Antigravity plugin ready: ${res.installDir}`);
      if (res.backupDir) {
        console.log(`[${cmd}] Backup created: ${res.backupDir}`);
      }
      const agyPath = findBinary('agy');
      if (agyPath) {
        const vRes = runCommand(agyPath, ['plugin', 'validate', '--strict', res.installDir], 15_000);
        if (vRes.status === 0) {
          console.log('[ok] Antigravity strict plugin validation passed.');
        } else {
          console.log('[warn] agy plugin validate returned warnings/errors:', (vRes.stderr || vRes.stdout || '').trim());
        }
      }
    }

    if (!flags.has('--skip-codex')) {
      const codexPath = findBinary('codex');
      if (codexPath) {
        const mktRes = runCommand(codexPath, ['plugin', 'marketplace', 'add', 'XShuyeX/BiMo'], 30_000);
        if (mktRes.status !== 0) {
          console.log('[warn] codex plugin marketplace add:', (mktRes.stderr || mktRes.stdout || '').trim());
        }
        const addRes = runCommand(codexPath, ['plugin', 'add', 'bimo@bimo'], 30_000);
        if (addRes.status === 0) {
          console.log('[ok] Codex plugin bimo@bimo installed.');
        } else {
          console.log(
            '[warn] Codex plugin registration hit an error (close Codex Desktop if open, or run manually):',
            (addRes.stderr || addRes.stdout || '').trim(),
          );
        }
      } else {
        console.log('[warn] codex CLI not found; skipped Codex plugin registration.');
      }
    }

    const diagCode = await runDoctor(false);
    process.exit(diagCode);
  }

  console.error(`Unknown command: ${cmd}. Run \`bimo --help\` for usage.`);
  process.exit(1);
}

main().catch((err) => {
  console.error('[bimo] CLI error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
