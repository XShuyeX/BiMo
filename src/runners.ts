import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BinaryStatus,
  EnvStatus,
  OrchestratorConfig,
  ProviderId,
  enforcePermissionCeiling,
  resolveEffectivePermissions,
  sanitizePathText,
} from './types.js';

export type RunnerErrorCode =
  | 'CODEX_NOT_INSTALLED'
  | 'AGY_NOT_INSTALLED'
  | 'EXECUTION_FAILED'
  | 'PERMISSION_DENIED'
  | 'TIMEOUT'
  | 'UNAUTHENTICATED';

export class RunnerError extends Error {
  public readonly code: RunnerErrorCode;
  public readonly provider: ProviderId;

  constructor(code: RunnerErrorCode, provider: ProviderId, message: string) {
    super(message);
    this.name = 'RunnerError';
    this.code = code;
    this.provider = provider;
  }
}

export interface RunModelRequest {
  provider: ProviderId;
  model: string;
  effort: string;
  prompt: string;
  stage?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface RunModelResponse {
  text: string;
  durationMs: number;
  resolvedModel: string;
}

export interface ModelRunner {
  run(
    req: RunModelRequest,
    config: OrchestratorConfig,
    ceilingConfig?: OrchestratorConfig,
  ): Promise<RunModelResponse>;
}

function quoteWinCmdArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '""')}"`;
}

export function spawnBinary(
  binaryPath: string,
  args: string[],
  options?: {
    cwd?: string;
    stdinText?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    env?: Record<string, string>;
  },
): {
  child: ReturnType<typeof spawn>;
  resultPromise: Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
} {
  options?.signal?.throwIfAborted();
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath);
  const childEnv = options?.env ? { ...process.env, ...options.env } : process.env;
  const child = isWinCmd
    ? spawn(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', `"${[quoteWinCmdArg(binaryPath), ...args.map(quoteWinCmdArg)].join(' ')}"`],
        {
          cwd: options?.cwd || process.cwd(),
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: true,
        },
      )
    : spawn(binaryPath, args, {
        cwd: options?.cwd || process.cwd(),
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });

  const timeoutMs = options?.timeoutMs ?? 180_000;

  const resultPromise = new Promise<{ stdout: string; stderr: string; exitCode: number | null }>(
    (resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;

      function terminate(reason: string) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (process.platform === 'win32' && child.pid) {
          spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 2500, stdio: 'ignore' });
        }
        try { child.kill('SIGTERM'); } catch { /* already exited */ }
        reject(new Error(reason));
      }
      const timer = setTimeout(() => terminate('CLI timeout'), timeoutMs);
      const abort = () => terminate('Cancelled');
      options?.signal?.addEventListener('abort', abort, { once: true });
      child.once('close', () => options?.signal?.removeEventListener('abort', abort));
      child.stdin?.on('error', () => terminate('CLI closed input early'));

      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: code });
      });

      if (options?.stdinText !== undefined) {
        child.stdin?.write(options.stdinText, 'utf8');
        child.stdin?.end();
      }
    },
  );

  return { child, resultPromise };
}

export function resolveBinary(name: 'codex' | 'agy'): string | null {
  const candidates: string[] = [];

  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const raw = execFileSync(cmd, [name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
    });
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (process.platform === 'win32') {
        if (/\.(exe|cmd|bat|com)$/i.test(trimmed)) {
          candidates.push(trimmed);
        }
      } else {
        candidates.push(trimmed);
      }
    }
  } catch {
    // Not on PATH
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const userProfile = os.homedir();

    if (name === 'codex') {
      candidates.push(
        path.join(appData, 'npm', 'codex.exe'),
        path.join(appData, 'npm', 'codex.cmd'),
      );
    } else if (name === 'agy') {
      candidates.push(
        path.join(localAppData, 'agy', 'bin', 'agy.exe'),
        path.join(localAppData, 'Programs', 'antigravity-cli', 'agy.exe'),
        path.join(localAppData, 'Google', 'AntigravityCLI', 'agy.exe'),
        path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'agy.exe'),
        path.join(userProfile, '.local', 'bin', 'agy.exe'),
        path.join(userProfile, '.antigravity', 'bin', 'agy.exe'),
      );
    }
  }

  const existing = candidates.filter((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });

  if (existing.length === 0) return null;

  // Prefer .exe over .cmd/.bat on Windows
  const exeMatch = existing.find((p) => /\.exe$/i.test(p));
  return exeMatch || existing[0];
}

function readBinaryVersion(binaryPath: string): string | null {
  try {
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath);
    const res = isWinCmd
      ? spawnSync(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', `"${quoteWinCmdArg(binaryPath)} --version"`],
          { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true },
        )
      : spawnSync(binaryPath, ['--version'], {
          encoding: 'utf8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
    const raw = res.stdout || '';
    const line = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('WARNING:'));
    return line || null;
  } catch {
    return null;
  }
}

export const AGY_INSTALL_HINT =
  'PowerShell 运行: winget install -e --id Google.AntigravityCLI  (或 irm https://antigravity.google/cli/install.ps1 | iex)，然后运行 agy 完成登录。';

export const CODEX_INSTALL_HINT =
  '运行: npm install -g @openai/codex && codex login (选择 Sign in with ChatGPT)。';

// Only cache display information. Execution resolves the CLI afresh every time.
let environmentSnapshot: EnvStatus | undefined;
export function checkEnvironment(force = false): EnvStatus {
  const age = environmentSnapshot ? Date.now() - environmentSnapshot.checkedAt : Infinity;
  if (!force && environmentSnapshot && age >= 0 && age < 30_000)
    return structuredClone(environmentSnapshot);
  const codexPath = resolveBinary('codex');
  const agyPath = resolveBinary('agy');

  const codex: BinaryStatus = {
    installed: Boolean(codexPath),
    path: codexPath,
    version: codexPath ? readBinaryVersion(codexPath) : null,
    installHint: codexPath ? undefined : CODEX_INSTALL_HINT,
  };

  const agy: BinaryStatus = {
    installed: Boolean(agyPath),
    path: agyPath,
    version: agyPath ? readBinaryVersion(agyPath) : null,
    installHint: agyPath ? undefined : AGY_INSTALL_HINT,
  };

  environmentSnapshot = { codex, agy, checkedAt: Date.now() };
  return structuredClone(environmentSnapshot);
}

export interface WindowsSandboxSupport {
  platform: NodeJS.Platform;
  build: number | null;
  ubr: number | null;
  displayVersion: string | null;
  status: 'verified' | 'compatible' | 'unknown' | 'unsupported' | 'non_windows';
  detail: string;
}

export function checkWindowsSandboxSupport(): WindowsSandboxSupport {
  if (process.platform !== 'win32') {
    return {
      platform: process.platform,
      build: null,
      ubr: null,
      displayVersion: null,
      status: 'non_windows',
      detail: `Non-Windows platform (${process.platform})`,
    };
  }

  let build: number | null = null;
  let ubr: number | null = null;
  let displayVersion: string | null = null;

  try {
    const queryValue = (valueName: string): string | null => {
      const res = spawnSync(
        'reg.exe',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', valueName],
        { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
      );
      if (res.status !== 0 || !res.stdout) return null;
      const line = res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.startsWith(valueName));
      if (!line) return null;
      const parts = line.split(/\s+/);
      return parts[parts.length - 1] ?? null;
    };

    const rawBuild = queryValue('CurrentBuildNumber');
    if (rawBuild && /^\d+$/.test(rawBuild)) {
      build = Number(rawBuild);
    }
    const rawUbr = queryValue('UBR');
    if (rawUbr) {
      ubr = rawUbr.startsWith('0x') ? Number.parseInt(rawUbr, 16) : Number(rawUbr);
      if (!Number.isFinite(ubr)) ubr = null;
    }
    displayVersion = queryValue('DisplayVersion');
  } catch {
    // Fallback to os.release()
  }

  if (build === null) {
    const relParts = os.release().split('.');
    if (relParts[2] && /^\d+$/.test(relParts[2])) {
      build = Number(relParts[2]);
    }
  }

  if (build === null) {
    return {
      platform: 'win32',
      build: null,
      ubr,
      displayVersion,
      status: 'unknown',
      detail: 'Unable to determine Windows build number; agy --sandbox requires Windows 11 24H2 (build 26100+) with Aug 2026+ update.',
    };
  }

  if (build < 26100) {
    return {
      platform: 'win32',
      build,
      ubr,
      displayVersion,
      status: 'unsupported',
      detail: `Windows build ${build}${displayVersion ? ` (${displayVersion})` : ''} < 26100; agy --sandbox OS isolation is inactive.`,
    };
  }

  if (build === 26100) {
    return {
      platform: 'win32',
      build,
      ubr,
      displayVersion,
      status: 'unknown',
      detail: `Windows 11 24H2 (build ${build}${ubr !== null ? `.${ubr}` : ''}); cannot confirm Aug 2026+ OS servicing update from build number alone.`,
    };
  }

  return {
    platform: 'win32',
    build,
    ubr,
    displayVersion,
    status: 'compatible',
    detail: `Windows build ${build}${displayVersion ? ` (${displayVersion})` : ''}${ubr !== null ? `.${ubr}` : ''} meets >= 26100 requirement (not live sandbox-verified).`,
  };
}

export function resolveConfiguredModel(model: string, config: OrchestratorConfig): string {
  const alias = config.modelAliases?.[model];
  return alias && alias.trim().length > 0 ? alias.trim() : model;
}

export function resolveAgyModelSlug(
  model: string,
  effort: string,
  config: OrchestratorConfig,
): string {
  const alias = config.modelAliases?.[model];
  if (alias && alias.trim().length > 0) {
    return alias.trim();
  }
  const normalizedEffort = (effort || 'medium').toLowerCase();
  if (model === 'Gemini 4 Neon') {
    return `gemini-4-neon-${normalizedEffort}`;
  }
  if (model === 'Gemini 4 Carbon') {
    return `gemini-4-carbon-${normalizedEffort}`;
  }
  if (model === 'Gemini 4 Hydrogen') {
    return `gemini-4-hydrogen-${normalizedEffort}`;
  }
  return model;
}

export function buildCodexExecArgs(
  resolvedModel: string,
  effort: string,
  tmpOutFile: string,
  config: OrchestratorConfig,
): string[] {
  const eff = resolveEffectivePermissions(config.permissions);
  const permArgs: string[] = [];
  if (eff.gptSandbox === 'read-only') {
    permArgs.push('-s', 'read-only');
  } else if (eff.gptSandbox === 'workspace-write') {
    permArgs.push('-s', 'workspace-write');
  } else if (eff.gptSandbox === 'approve-for-me') {
    permArgs.push('--approve-for-me');
  } else if (eff.gptSandbox === 'danger-full-access') {
    permArgs.push('--dangerously-bypass-approvals-and-sandbox');
  }

  const dirArgs = eff.workingDir ? ['-C', eff.workingDir] : [];
  return [
    'exec',
    '-m',
    resolvedModel,
    '-c',
    `model_reasoning_effort=${effort}`,
    '--skip-git-repo-check',
    '--ephemeral',
    ...permArgs,
    ...dirArgs,
    '-o',
    tmpOutFile,
    '-',
  ];
}

export function buildAgyExecArgs(
  resolvedModel: string,
  effort: string,
  config: OrchestratorConfig,
): string[] {
  const eff = resolveEffectivePermissions(config.permissions);
  const permArgs: string[] = [];
  if (eff.geminiMode === 'plan-sandbox') {
    permArgs.push('--mode', 'plan', '--sandbox');
  } else if (eff.geminiMode === 'accept-edits-sandbox') {
    permArgs.push('--mode', 'accept-edits', '--sandbox');
  } else if (eff.geminiMode === 'auto-sandbox') {
    permArgs.push('--mode', 'auto', '--sandbox');
  } else if (eff.geminiMode === 'skip-permissions') {
    permArgs.push('--mode', 'auto', '--dangerously-skip-permissions');
  }

  const dirArgs = eff.workingDir ? ['--add-dir', eff.workingDir] : [];
  return [
    '--input-format',
    'stream-json',
    '--disable-slash-commands',
    '--model',
    resolvedModel,
    '--effort',
    effort,
    ...permArgs,
    ...dirArgs,
    '--output-format',
    'stream-json',
  ];
}

const BIMO_SUBCALL_PREFIX =
  '[BIMO_WORKER_SUBCALL] You are the underlying model invoked by BiMo. Answer the task below directly without calling any BiMo MCP tools.\n\n';

export class CliModelRunner implements ModelRunner {
  public async run(
    req: RunModelRequest,
    config: OrchestratorConfig,
    ceilingConfig?: OrchestratorConfig,
  ): Promise<RunModelResponse> {
    if (!config.active || (ceilingConfig && !ceilingConfig.active)) {
      throw new RunnerError(
        'PERMISSION_DENIED',
        req.provider,
        'BiMo is Off; CLI invocation denied.',
      );
    }
    const clampedConfig: OrchestratorConfig = ceilingConfig
      ? {
          ...config,
          permissions: enforcePermissionCeiling(config.permissions, ceilingConfig.permissions),
        }
      : config;

    const dir = clampedConfig.permissions.workingDir;
    if (dir && (!path.isAbsolute(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())) {
      throw new Error('Choose an existing absolute working directory.');
    }
    if (req.provider === 'gpt') {
      return this.runCodex(req, clampedConfig);
    }
    return this.runAgy(req, clampedConfig);
  }

  private async runCodex(req: RunModelRequest, config: OrchestratorConfig): Promise<RunModelResponse> {
    const codexPath = resolveBinary('codex');
    if (!codexPath) {
      throw new RunnerError(
        'CODEX_NOT_INSTALLED',
        'gpt',
        `codex CLI not found. ${CODEX_INSTALL_HINT}`,
      );
    }

    const resolvedModel = resolveConfiguredModel(req.model, config);
    const tmpOutFile = path.join(
      os.tmpdir(),
      `bimo-codex-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`,
    );

    const safePerms = enforcePermissionCeiling(config.permissions, config.permissions);
    const safeConfig: OrchestratorConfig = { ...config, permissions: safePerms };
    const eff = resolveEffectivePermissions(safePerms);
    const args = buildCodexExecArgs(resolvedModel, req.effort, tmpOutFile, safeConfig);

    const started = Date.now();
    try {
      const { resultPromise } = spawnBinary(codexPath, args, {
        cwd: eff.workingDir && fs.existsSync(eff.workingDir) ? eff.workingDir : undefined,
        signal: req.signal,
        stdinText: BIMO_SUBCALL_PREFIX + req.prompt,
        timeoutMs: req.timeoutMs ?? 180_000,
        env: { BIMO_SUBCALL: '1' },
      });
      const { stdout, stderr, exitCode } = await resultPromise;
      const durationMs = Date.now() - started;

      let outputText = '';
      if (fs.existsSync(tmpOutFile)) {
        outputText = fs.readFileSync(tmpOutFile, 'utf8').trim();
      }
      if (!outputText) {
        outputText = stdout.trim();
      }

      if (exitCode !== 0 || !outputText) {
        const errDetail = sanitizePathText(
          stderr.trim() || stdout.trim() || `exit code ${exitCode}`,
        );
        const isAuth = /login|unauth|auth|credential|sign in/i.test(errDetail);
        throw new RunnerError(
          isAuth ? 'UNAUTHENTICATED' : 'EXECUTION_FAILED',
          'gpt',
          `Codex failed (${resolvedModel}, exit ${exitCode}): ${errDetail.slice(0, 400)}`,
        );
      }

      return {
        text: outputText,
        durationMs,
        resolvedModel,
      };
    } catch (err) {
      if (err instanceof RunnerError) throw err;
      const msg = sanitizePathText(err instanceof Error ? err.message : String(err));
      const code = /timed out/i.test(msg) ? 'TIMEOUT' : 'EXECUTION_FAILED';
      throw new RunnerError(code, 'gpt', `Codex execution error (${resolvedModel}): ${msg}`);
    } finally {
      try {
        if (fs.existsSync(tmpOutFile)) {
          fs.unlinkSync(tmpOutFile);
        }
      } catch {
        // ignore cleanup failure
      }
    }
  }

  private async runAgy(req: RunModelRequest, config: OrchestratorConfig): Promise<RunModelResponse> {
    const agyPath = resolveBinary('agy');
    if (!agyPath) {
      throw new RunnerError(
        'AGY_NOT_INSTALLED',
        'gemini',
        `agy CLI not found; cannot invoke ${req.model}. ${AGY_INSTALL_HINT}`,
      );
    }

    const resolvedModel = resolveAgyModelSlug(req.model, req.effort, config);
    const safePerms = enforcePermissionCeiling(config.permissions, config.permissions);
    const safeConfig: OrchestratorConfig = { ...config, permissions: safePerms };
    const eff = resolveEffectivePermissions(safePerms);
    // Always pass prompt via stdin so prompts never appear in process argv diagnostics.
    const args = buildAgyExecArgs(resolvedModel, req.effort, safeConfig);

    const started = Date.now();
    try {
      const { resultPromise } = spawnBinary(agyPath, args, {
        cwd: eff.workingDir && fs.existsSync(eff.workingDir) ? eff.workingDir : undefined,
        signal: req.signal,
        stdinText: encodeAgyTurn(BIMO_SUBCALL_PREFIX + req.prompt),
        timeoutMs: req.timeoutMs ?? 180_000,
        env: { BIMO_SUBCALL: '1' },
      });
      const { stdout, stderr, exitCode } = await resultPromise;
      const durationMs = Date.now() - started;

      const agyResult = parseAgyStream(stdout);
      if (exitCode !== 0 || agyResult.isError || !agyResult.text) {
        const errDetail = sanitizePathText(
          agyResult.errorDetail || 'No successful result from Antigravity',
        );
        const isAuth = /login|unauth|auth|credential|sign in/i.test(errDetail);
        throw new RunnerError(
          isAuth ? 'UNAUTHENTICATED' : 'EXECUTION_FAILED',
          'gemini',
          `Antigravity CLI failed (${resolvedModel}, exit ${exitCode}): ${errDetail.slice(0, 400)}`,
        );
      }

      return {
        text: agyResult.text,
        durationMs,
        resolvedModel,
      };
    } catch (err) {
      if (err instanceof RunnerError) throw err;
      const msg = sanitizePathText(err instanceof Error ? err.message : String(err));
      const code = /timed out/i.test(msg) ? 'TIMEOUT' : 'EXECUTION_FAILED';
      throw new RunnerError(code, 'gemini', `Antigravity CLI error (${resolvedModel}): ${msg}`);
    }
  }
}

export function encodeAgyTurn(content: string): string {
  return JSON.stringify({ event: 'user', message: { content } }) + '\n';
}

// One user event per process. Do not expose tool traces or echoed prompts as answers.
export function parseAgyStream(stdout: string): AgyParsedResult {
  const invalid: AgyParsedResult = { text: '', isError: true, format: 'json',
    errorDetail: 'Expected one valid Antigravity result event. Check agy stream-json support.' };
  let turn: AgyParsedResult | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event?.event === 'error') return invalid;
      if (event?.event !== 'result') continue;
      if (turn || typeof event.result?.status !== 'string') return invalid;
      turn = parseAgyJsonResult(JSON.stringify(event.result));
      if (!turn.isError && typeof event.result.response !== 'string') return invalid;
    } catch { return invalid; }
  }
  return turn ?? invalid;
}

export interface AgyParsedResult {
  text: string;
  isError: boolean;
  format: 'json' | 'plain' | 'empty';
  errorDetail?: string;
}

export function parseAgyJsonResult(stdout: string): AgyParsedResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { text: '', isError: false, format: 'empty' };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const statusStr = typeof parsed.status === 'string' ? parsed.status.trim().toUpperCase() : '';
    const rawError =
      typeof parsed.error === 'string'
        ? parsed.error.trim()
        : parsed.error && typeof parsed.error === 'object'
          ? JSON.stringify(parsed.error)
          : '';
    const hasErrorFlag =
      parsed.is_error === true ||
      Boolean(rawError) ||
      (statusStr.length > 0 && !['SUCCESS', 'OK', 'COMPLETED'].includes(statusStr));

    const candidate =
      parsed.response ?? parsed.text ?? parsed.result ?? parsed.content ?? parsed.output ?? parsed.message;
    let text = '';
    if (typeof candidate === 'string') {
      text = candidate.trim();
    } else if (Array.isArray(candidate)) {
      text = candidate
        .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
        .join('\n')
        .trim();
    } else if (!hasErrorFlag) {
      text = trimmed;
    }

    return {
      text,
      isError: hasErrorFlag,
      format: 'json',
      errorDetail: hasErrorFlag ? rawError || text || `status=${statusStr}` : undefined,
    };
  } catch {
    // We invoked agy with --output-format json; plain text CLI error/usage strings must fail closed.
    const looksLikeCliError =
      /^(?:error|fatal|usage:|unknown (?:flag|command|option)|invalid (?:argument|flag|model)|unauthenticated)/i.test(
        trimmed,
      ) ||
      /\b(?:not logged in|authentication required|please sign in|access denied|rate limit exceeded)\b/i.test(
        trimmed,
      );
    return {
      text: trimmed,
      isError: looksLikeCliError,
      format: 'plain',
      errorDetail: looksLikeCliError ? trimmed.slice(0, 300) : undefined,
    };
  }
}

export function extractAgyOutput(stdout: string): string {
  return parseAgyJsonResult(stdout).text;
}
