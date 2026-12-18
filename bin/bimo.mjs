#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RollbackFailedError,
  UnsafePathError,
  getCodexCacheRoot,
  getInstallDir,
  getLatestBackup,
  installPluginFiles,
  restoreBackup,
  restoreCodexCacheFromBackup,
  safeUninstallPluginFiles,
  verifyArchiveSha256,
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

const BIMO_AGENTS_START = '<!-- BIMO_ROUTING_START -->';
const BIMO_AGENTS_END = '<!-- BIMO_ROUTING_END -->';
const BIMO_AGENTS_BLOCK = `${BIMO_AGENTS_START}
# BiMo Active Routing Rule (managed by bimo CLI; safe to keep alongside your own rules)
- **Subcall shield**: If this prompt starts with or contains \`[BIMO_WORKER_SUBCALL]\`, you were spawned by BiMo. Answer the prompt directly and NEVER call any BiMo MCP tool.
- **Panel**: When asked to open BiMo, check 5h/weekly quotas, or change models/permissions, call BiMo's \`open_panel\`.
- **Mandatory delegation when BiMo is Active**: Before answering any normal user message (no \`@BiMo\` mention needed), call BiMo's \`get_active_config\` MCP tool first:
  - If \`active: true\` / \`mustDelegate: true\`: you MUST delegate the message to BiMo's \`run_orchestration\` (even when Orchestrator is Off in Single Model mode, e.g. \`Gemini 4 Neon\`) with \`task\` and an optional concise \`context_brief\` (<=300 chars), then return BiMo's answer verbatim. Do NOT answer directly with the host model.
  - If \`active: false\` / \`mustDelegate: false\`: answer normally with the native host model and do NOT call \`run_orchestration\`.
${BIMO_AGENTS_END}`;

export function getCodexHomeDir(override) {
  return path.resolve(override || process.env.BIMO_CODEX_HOME || path.join(os.homedir(), '.codex'));
}

function stripManagedAgentsBlock(text) {
  const escapedStart = BIMO_AGENTS_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedEnd = BIMO_AGENTS_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return String(text || '')
    .replace(new RegExp(`\\r?\\n?${escapedStart}[\\s\\S]*?${escapedEnd}\\r?\\n?`, 'g'), '\n')
    .replace(/\r?\n$/, '');
}

export function syncCodexAgentsRule(codexHomeOverride) {
  const codexHome = getCodexHomeDir(codexHomeOverride);
  const agentsPath = path.join(codexHome, 'AGENTS.md');
  fs.mkdirSync(codexHome, { recursive: true });
  const existing = fs.existsSync(agentsPath) ? fs.readFileSync(agentsPath, 'utf8') : '';
  const cleaned = stripManagedAgentsBlock(existing).trimEnd();
  const next = cleaned ? `${cleaned}\n\n${BIMO_AGENTS_BLOCK}\n` : `${BIMO_AGENTS_BLOCK}\n`;
  const tmp = `${agentsPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, next, 'utf8');
  fs.renameSync(tmp, agentsPath);
  return agentsPath;
}

export function removeCodexAgentsRule(codexHomeOverride) {
  const codexHome = getCodexHomeDir(codexHomeOverride);
  const agentsPath = path.join(codexHome, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) return false;
  const existing = fs.readFileSync(agentsPath, 'utf8');
  if (!existing.includes(BIMO_AGENTS_START)) return false;
  const cleaned = stripManagedAgentsBlock(existing).trimEnd();
  const tmp = `${agentsPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, cleaned ? `${cleaned}\n` : '', 'utf8');
  fs.renameSync(tmp, agentsPath);
  return true;
}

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

function readPluginVersionFromDir(dir) {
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

function detectCodexCacheStatus() {
  const cacheRoot = getCodexCacheRoot();
  if (!fs.existsSync(cacheRoot)) {
    return { installed: false, version: null, cacheDir: null, serverCjs: null };
  }
  // Support either direct plugin dir (<cacheRoot>/plugin.json) or versioned layout (<cacheRoot>/<ver>/plugin.json)
  const directVer = readPluginVersionFromDir(cacheRoot);
  if (directVer || fs.existsSync(path.join(cacheRoot, 'dist', 'server.cjs'))) {
    const srv = path.join(cacheRoot, 'dist', 'server.cjs');
    return {
      installed: true,
      version: directVer,
      cacheDir: cacheRoot,
      serverCjs: fs.existsSync(srv) ? srv : null,
    };
  }

  const versionDirs = fs
    .readdirSync(cacheRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => compareSemver(b, a));

  for (const verDir of versionDirs) {
    const full = path.join(cacheRoot, verDir);
    const srv = path.join(full, 'dist', 'server.cjs');
    const ver =
      readPluginVersionFromDir(path.join(full, '.codex-plugin')) ||
      readPluginVersionFromDir(full) ||
      verDir;
    if (fs.existsSync(srv) || ver) {
      return {
        installed: true,
        version: ver,
        cacheDir: full,
        serverCjs: fs.existsSync(srv) ? srv : null,
      };
    }
  }
  return { installed: false, version: null, cacheDir: null, serverCjs: null };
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
      status: 'unknown',
      build: null,
      ubr,
      displayVersion,
      detail: 'Unknown Windows build; agy --sandbox requires Windows 11 24H2 (26100+) with Aug 2026+ update.',
    };
  }
  if (build < WIN_SANDBOX_MIN_BUILD) {
    return {
      status: 'unsupported',
      build,
      ubr,
      displayVersion,
      detail: `Unsupported: Windows build ${build}${displayVersion ? ` (${displayVersion})` : ''} < ${WIN_SANDBOX_MIN_BUILD} (agy --sandbox OS isolation inactive).`,
    };
  }
  if (build === WIN_SANDBOX_MIN_BUILD) {
    return {
      status: 'unknown',
      build,
      ubr,
      displayVersion,
      detail: `Unknown update level: Windows 11 24H2 (${build}${Number.isFinite(ubr) ? `.${ubr}` : ''}); cannot confirm Aug 2026+ update from build number alone.`,
    };
  }
  return {
    status: 'compatible',
    build,
    ubr,
    displayVersion,
    detail: `Compatible: Windows build ${build}${displayVersion ? ` (${displayVersion})` : ''}${Number.isFinite(ubr) ? `.${ubr}` : ''} >= 26100 (runtime enforcement unverified).`,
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
          clientInfo: { name: 'bimo-doctor', version: '2.0.4' },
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
        params: { clientInfo: { name: 'bimo-doctor', version: '2.0.4' } },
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

  const repoServer = path.join(ROOT, 'plugins', 'bimo', 'dist', 'server.cjs');
  if (ciMode || repoMode) {
    if (fs.existsSync(repoServer)) {
      const mcpRes = await probeMcpServer(repoServer);
      if (mcpRes.ok) {
        console.log(`[OK]   MCP Server (${mcpRes.detail})`);
      } else {
        console.log(`[FAIL] MCP Server (${mcpRes.detail})`);
        hasFatal = true;
      }
    } else {
      console.log('[FAIL] Built repo server.cjs not found. Run: npm run build');
      hasFatal = true;
    }
    if (ciMode) {
      console.log('[INFO] CI mode: skipping live Codex/Antigravity user login & Windows registry checks');
      if (hasMissingDep) return EXIT_MISSING_DEP;
      return hasFatal ? EXIT_FATAL : EXIT_OK;
    }
  }

  const winSandbox = probeWindowsSandbox();
  if (winSandbox.status === 'verified' || winSandbox.status === 'compatible') {
    console.log(`[OK]   Windows Terminal Sandbox (${winSandbox.detail})`);
  } else if (winSandbox.status === 'unknown' || winSandbox.status === 'unsupported') {
    console.log(`[WARN] Windows Terminal Sandbox (${winSandbox.detail})`);
  } else {
    console.log(`[INFO] OS: ${winSandbox.detail}`);
  }

  // Independent Antigravity host check (skipped only if --skip-agy)
  if (!skipAgy) {
    const installDir = getInstallDir();
    const agyServer = path.join(installDir, 'dist', 'server.cjs');
    const agyVer = readPluginVersionFromDir(installDir);

    if (fs.existsSync(agyServer)) {
      console.log(`[OK]   Antigravity plugin installed (${agyVer || 'unknown'})`);
      const mcpRes = await probeMcpServer(agyServer);
      if (mcpRes.ok) {
        console.log(`[OK]   Antigravity MCP Server (${mcpRes.detail})`);
      } else {
        console.log(`[FAIL] Antigravity MCP Server (${mcpRes.detail})`);
        hasFatal = true;
      }
    } else {
      console.log(`[FAIL] Antigravity plugin server.cjs not found at ${agyServer}. Run: node bin/bimo.mjs install`);
      hasFatal = true;
    }

    if (!skipCliChecks) {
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
  }

  // Independent Codex host check (skipped only if --skip-codex)
  if (!skipCodex) {
    const codexCache = detectCodexCacheStatus();
    if (codexCache.installed) {
      console.log(`[OK]   Codex plugin cached (${codexCache.version || 'unknown'})`);
      if (codexCache.serverCjs) {
        const codexMcp = await probeMcpServer(codexCache.serverCjs);
        if (codexMcp.ok) {
          console.log(`[OK]   Codex MCP Server (${codexMcp.detail})`);
        } else {
          console.log(`[FAIL] Codex MCP Server (${codexMcp.detail})`);
          hasFatal = true;
        }
      } else {
        console.log('[FAIL] Codex cached plugin missing dist/server.cjs');
        hasFatal = true;
      }
    } else {
      console.log('[FAIL] Codex plugin cache for bimo@bimo not found (run: codex plugin add bimo@bimo)');
      hasFatal = true;
    }

    if (!skipCliChecks) {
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
  }

  if (hasMissingDep) return EXIT_MISSING_DEP;
  if (hasFatal) return EXIT_FATAL;
  if (needsAuth) return EXIT_AUTH_REQUIRED;
  return EXIT_OK;
}

function ghReleases() {
  const result = spawnSync('gh', ['api', '--hostname', 'github.com', 'repos/XShuyeX/BiMo/releases'], {
    encoding:'utf8', timeout:15000, windowsHide:true, env:{...process.env, GH_PROMPT_DISABLED:'1'},
  });
  if (result.status !== 0) throw new Error('Release lookup failed.');
  return JSON.parse(result.stdout);
}

export async function fetchLatestRelease(explicitTag, request = fetch, fallback = ghReleases) {
  const valid = /^v\d+\.\d+\.\d+$/;
  let tag = explicitTag;
  if (!tag) {
    let rows;
    try {
      const res = await request('https://api.github.com/repos/XShuyeX/BiMo/releases', {
        headers:{Accept:'application/vnd.github+json', 'User-Agent':'bimo-cli/2.0.4'},
        signal:AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      rows = await res.json();
    } catch {
      try { rows = fallback(); } catch { rows = []; }
    }
    tag = Array.isArray(rows) && rows.find(r => !r.draft && r.published_at && valid.test(r.tag_name))?.tag_name;
  }
  if (!valid.test(tag)) throw new Error('No published release found. Specify --version v2.0.4 or use the verified ZIP.');
  // Pinned versions never require REST quota or credentials.
  const base = 'https://github.com/XShuyeX/BiMo/releases/download/' + tag + '/';
  return {tag_name: tag, assets: ['SHA256SUMS.txt', 'bimo-' + tag + '.zip'].map(name =>
    ({name, browser_download_url:base + name}))};
}

export async function downloadReleaseSourceCopy(release) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-release-'));
  try {
    return await extractRelease(release, tmpDir);
  } catch (err) {
    fs.rmSync(tmpDir, {recursive:true, force:true});
    throw err;
  }
}

async function extractRelease(release, tmpDir) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const findAsset = (pred) => assets.find(pred);
  const sumsAsset = findAsset((a) => a.name === 'SHA256SUMS.txt');
  if (!sumsAsset?.browser_download_url) {
    throw new Error(`Release ${release?.tag_name} is missing SHA256SUMS.txt`);
  }

  const downloadText = async (u) => {
    const r = await fetch(u, { signal: AbortSignal.timeout(90000), headers: { 'User-Agent': 'bimo-cli/2.0.4' } });
    if (!r.ok) throw new Error(`Download failed (${r.status}): ${u}`);
    return r.text();
  };
  const downloadBytes = async (u) => {
    const r = await fetch(u, { signal: AbortSignal.timeout(90000), headers: { 'User-Agent': 'bimo-cli/2.0.4' } });
    if (!r.ok) throw new Error(`Download failed (${r.status}): ${u}`);
    return Buffer.from(await r.arrayBuffer());
  };

  const sumsText = await downloadText(sumsAsset.browser_download_url);
  const tagName = String(release?.tag_name || '');
  const fullZipAsset = findAsset(
    (a) =>
      typeof a.name === 'string' &&
      a.name === `bimo-${tagName}.zip` && /^v\d+\.\d+\.\d+$/.test(tagName),
  );

  if (fullZipAsset?.browser_download_url) {
    const zipPath = path.join(tmpDir, fullZipAsset.name);
    fs.writeFileSync(zipPath, await downloadBytes(fullZipAsset.browser_download_url));
    verifyArchiveSha256(zipPath, sumsText, fullZipAsset.name);

    const extractDir = path.join(tmpDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true });
    const expandRes =
      process.platform === 'win32'
        ? spawnSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-Command',
              "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
              '[IO.Compression.ZipFile]::ExtractToDirectory($env:BIMO_ARCHIVE_FILE,$env:BIMO_ARCHIVE_DEST)',
            ],
            { encoding:'utf8', windowsHide:true, timeout:60000, env:{
              ...process.env, BIMO_ARCHIVE_FILE:zipPath, BIMO_ARCHIVE_DEST:extractDir,
            } },
          )
        : spawnSync('unzip', ['-q', zipPath, '-d', extractDir], { encoding: 'utf8' });

    if (expandRes.status !== 0) {
      throw new Error(`Failed extracting release package: ${expandRes.error?.message || expandRes.stderr || expandRes.stdout}`);
    }

    const candidates = [
      path.join(extractDir, 'plugins', 'bimo'),
      path.join(extractDir, 'bimo'),
      extractDir,
    ];
    const pluginCopy = candidates.find((c) => fs.existsSync(path.join(c, 'plugin.json')));
    if (!pluginCopy) {
      throw new Error('Extracted release archive missing plugins/bimo/plugin.json');
    }
    verifySha256Sums(path.join(pluginCopy, 'dist'), sumsText);
    if (readPluginVersionFromDir(pluginCopy) !== tagName.slice(1) ||
        readPluginVersionFromDir(path.join(pluginCopy, '.codex-plugin')) !== tagName.slice(1))
      throw new Error('Plugin version does not match the requested release.');
    return { tmpDir, pluginCopy, tagName };
  }

  throw new Error('This release has no complete verified plugin archive.');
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
    console.log(`BiMo Windows CLI (v2.0.4 Beta)
Usage:
  bimo install   [--remove-legacy] [--skip-codex] [--skip-agy] [--skip-cli-checks]
  bimo update    [--offline] [--from-release] [--version <tag>] [--remove-legacy] [--skip-codex] [--skip-agy]
  bimo rollback  [--skip-codex]
  bimo uninstall [--skip-codex] [--skip-agy] [--skip-cli-checks]
  bimo doctor    [--ci] [--repo] [--skip-codex] [--skip-agy] [--skip-cli-checks]

Exit codes:
  0  All targeted hosts & checks passed
  1  Installation, uninstall guard, or MCP probe failed
  2  Partial success (one host succeeded, another failed/locked)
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
      if (err instanceof UnsafePathError) {
        console.error('[rollback] Safety error:', err.message);
        process.exit(EXIT_FATAL);
      }
      console.error('[rollback] Antigravity restore failed:', err instanceof Error ? err.message : String(err));
      process.exit(EXIT_ROLLBACK_FAILED);
    }

    if (!skipCodex && meta?.codexInstalled) {
      const restoredLocalCache = restoreCodexCacheFromBackup(latest);
      if (restoredLocalCache) {
        console.log(`[rollback] Restored Codex cache snapshot (${meta.codexVersion || 'unknown'}).`);
      }
      const codexPath = findBinary('codex');
      if (codexPath) {
        const refArgs =
          meta.codexVersion && /^\d+\.\d+\.\d+$/.test(meta.codexVersion)
            ? ['--ref', `v${meta.codexVersion}`]
            : [];
        if (refArgs.length > 0) {
          let mktRb = runCommand(codexPath, ['plugin', 'marketplace', 'add', 'XShuyeX/BiMo', ...refArgs], 30_000);
          if (mktRb.status !== 0 && /already/i.test(`${mktRb.stderr || ''}\n${mktRb.stdout || ''}`)) {
            runCommand(codexPath, ['plugin', 'marketplace', 'remove', 'bimo'], 15_000);
            mktRb = runCommand(codexPath, ['plugin', 'marketplace', 'add', 'XShuyeX/BiMo', ...refArgs], 30_000);
          }
        }
        const res = runCommand(codexPath, ['plugin', 'add', 'bimo@bimo'], 30_000);
        if (res.status === 0) {
          console.log(`[rollback] Reconciled Codex plugin bimo@bimo${meta.codexVersion ? ` (v${meta.codexVersion})` : ''}.`);
        } else {
          console.error('[rollback] Antigravity restored, but Codex reconciliation hit a lock/error. Close Codex Desktop and run `codex plugin add bimo@bimo`.');
          process.exit(EXIT_PARTIAL);
        }
      }
    }
    if (!skipCodex && meta?.codexInstalled && !findBinary('codex')) process.exit(EXIT_PARTIAL);
    process.exit(EXIT_OK);
  }

  if (cmd === 'uninstall') {
    let agyFailed = false;
    let codexFailed = false;
    if (!skipAgy) {
      try {
        const res = safeUninstallPluginFiles();
        if (res.skippedMissing) {
          console.log('[uninstall] Antigravity plugin directory already absent.');
        } else if (res.leftUnmanagedFiles) {
          console.log('[uninstall] Removed BiMo-managed files; preserved non-BiMo user files in directory.');
        } else {
          console.log(`[uninstall] Safely removed Antigravity BiMo plugin.`);
        }
      } catch (err) {
        console.error('[uninstall] Refused or failed removing Antigravity plugin:', err instanceof Error ? err.message : String(err));
        agyFailed = true;
      }
    }
    if (!skipCodex && !flags.has('--skip-codex-agents')) {
      try {
        if (removeCodexAgentsRule()) {
          console.log('[uninstall] Removed BiMo routing block from Codex AGENTS.md (user rules preserved).');
        }
      } catch (err) {
        console.log('[warn] Could not update Codex AGENTS.md:', err instanceof Error ? err.message : String(err));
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
    let targetCodexRef = getArgValue(argv, '--version');
    if (targetCodexRef && !/^v\d+\.\d+\.\d+$/.test(targetCodexRef)) throw new Error('Use a release tag such as v2.0.4.');
    if (!targetCodexRef && cmd === 'install' && !flags.has('--local-marketplace')) targetCodexRef = 'v2.0.4';
    if (cmd === 'update' && !flags.has('--offline')) {
      try {
        const latestRel = await fetchLatestRelease(targetCodexRef || undefined);
        const localVer = readPluginVersionFromDir(getInstallDir()) || '0.0.0';
        console.log(`[update] Remote release: ${latestRel?.tag_name || 'unknown'} | Local installed: v${localVer}`);
        if (latestRel?.tag_name) {
          const downloaded = await downloadReleaseSourceCopy(latestRel);
          releaseTmpDir = downloaded.tmpDir;
          sourceDir = downloaded.pluginCopy;
          targetCodexRef = downloaded.tagName || targetCodexRef;
          console.log(`[update] Downloaded and verified SHA-256 checksums for ${targetCodexRef}.`);
        }
      } catch (err) {
        console.log(`[warn] Release check/download skipped: ${err instanceof Error ? err.message : String(err)}`);
        if (!flags.has('--offline')) {
          process.exit(EXIT_FATAL);
        }
      }
    }

    const codexBefore = detectCodexCacheStatus();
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
          codexMeta: { codexInstalled: codexBefore.installed, codexVersion: codexBefore.version },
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

    if (!skipCodex && !flags.has('--skip-codex-agents')) {
      try {
        if (removeCodexAgentsRule()) {
          console.log('[uninstall] Removed BiMo routing block from Codex AGENTS.md (user rules preserved).');
        }
      } catch (err) {
        console.log('[warn] Could not update Codex AGENTS.md:', err instanceof Error ? err.message : String(err));
      }
    }
    if (!skipCodex && !skipCliChecks) {
      if (codexPath) {
        const local = flags.has('--local-marketplace');
        const mktArgs = ['plugin', 'marketplace', 'add', local ? ROOT : 'XShuyeX/BiMo'];
        if (targetCodexRef && !local) {
          mktArgs.push('--ref', targetCodexRef);
        }
        let mktRes = runCommand(codexPath, mktArgs, 30_000);
        if (mktRes.status !== 0 && (targetCodexRef || local) && /already/i.test(`${mktRes.stderr || ''}\n${mktRes.stdout || ''}`)) {
          runCommand(codexPath, ['plugin', 'marketplace', 'remove', 'bimo'], 15_000);
          mktRes = runCommand(codexPath, mktArgs, 30_000);
        }
        if (mktRes.status !== 0) {
          console.log('[fail] codex plugin marketplace add:', (mktRes.stderr || mktRes.stdout || '').trim());
          codexErr = true;
        } else {
          const addRes = runCommand(codexPath, ['plugin', 'add', 'bimo@bimo'], 30_000);
          if (addRes.status === 0) {
            console.log('[ok] Codex plugin bimo@bimo installed.');
            codexOk = true;
            if (!flags.has('--skip-codex-agents')) {
              try {
                const agentsPath = syncCodexAgentsRule();
                console.log(`[ok] Codex global routing rule synced: ${agentsPath}`);
              } catch (err) {
                console.log('[warn] Could not sync Codex AGENTS.md:', err instanceof Error ? err.message : String(err));
              }
            }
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

    // Precedence fix: missing required CLI takes priority over partial/warning codes
    if (!skipCliChecks && ((!skipAgy && !agyPath) || (!skipCodex && !codexPath))) {
      process.exit(EXIT_MISSING_DEP);
    }
    if (agyErr && codexErr) process.exit(EXIT_FATAL);
    if (agyErr || codexErr) {
      process.exit(EXIT_PARTIAL);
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
