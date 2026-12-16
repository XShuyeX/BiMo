import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BinaryStatus,
  EnvStatus,
  OrchestratorConfig,
  ProviderId,
  resolveEffectivePermissions,
} from './types.js';

export type RunnerErrorCode =
  | 'CODEX_NOT_INSTALLED'
  | 'AGY_NOT_INSTALLED'
  | 'EXECUTION_FAILED'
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
  timeoutMs?: number;
}

export interface RunModelResponse {
  text: string;
  durationMs: number;
  resolvedModel: string;
}

export interface ModelRunner {
  run(req: RunModelRequest, config: OrchestratorConfig): Promise<RunModelResponse>;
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
    timeoutMs?: number;
  },
): {
  child: ReturnType<typeof spawn>;
  resultPromise: Promise<{ stdout: string; stderr: string; exitCode: number | null }>;
} {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binaryPath);
  const child = isWinCmd
    ? spawn(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', `"${[quoteWinCmdArg(binaryPath), ...args.map(quoteWinCmdArg)].join(' ')}"`],
        {
          cwd: options?.cwd || process.cwd(),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: true,
        },
      )
    : spawn(binaryPath, args, {
        cwd: options?.cwd || process.cwd(),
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

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        reject(new Error(`Command timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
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

export function checkEnvironment(): EnvStatus {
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

  return {
    codex,
    agy,
    checkedAt: Date.now(),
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
  promptArg: string,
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
    '-p',
    promptArg,
    '--disable-slash-commands',
    '--model',
    resolvedModel,
    '--effort',
    effort,
    ...permArgs,
    ...dirArgs,
    '--output-format',
    'json',
  ];
}

export class CliModelRunner implements ModelRunner {
  public async run(req: RunModelRequest, config: OrchestratorConfig): Promise<RunModelResponse> {
    if (req.provider === 'gpt') {
      return this.runCodex(req, config);
    }
    return this.runAgy(req, config);
  }

  private async runCodex(req: RunModelRequest, config: OrchestratorConfig): Promise<RunModelResponse> {
    const codexPath = resolveBinary('codex');
    if (!codexPath) {
      throw new RunnerError(
        'CODEX_NOT_INSTALLED',
        'gpt',
        `未检测到 codex CLI。${CODEX_INSTALL_HINT}`,
      );
    }

    const resolvedModel = resolveConfiguredModel(req.model, config);
    const tmpOutFile = path.join(
      os.tmpdir(),
      `bimo-codex-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`,
    );

    const eff = resolveEffectivePermissions(config.permissions);
    const args = buildCodexExecArgs(resolvedModel, req.effort, tmpOutFile, config);

    const started = Date.now();
    try {
      const { resultPromise } = spawnBinary(codexPath, args, {
        cwd: eff.workingDir && fs.existsSync(eff.workingDir) ? eff.workingDir : undefined,
        stdinText: req.prompt,
        timeoutMs: req.timeoutMs ?? 180_000,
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

      if (exitCode !== 0 && !outputText) {
        const errDetail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
        const isAuth = /login|unauth|auth|credential|sign in/i.test(errDetail);
        throw new RunnerError(
          isAuth ? 'UNAUTHENTICATED' : 'EXECUTION_FAILED',
          'gpt',
          `Codex 调用失败 (${resolvedModel}): ${errDetail.slice(0, 400)}`,
        );
      }

      return {
        text: outputText,
        durationMs,
        resolvedModel,
      };
    } catch (err) {
      if (err instanceof RunnerError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      const code = /timed out/i.test(msg) ? 'TIMEOUT' : 'EXECUTION_FAILED';
      throw new RunnerError(code, 'gpt', `Codex 执行异常 (${resolvedModel}): ${msg}`);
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
        `未检测到 agy CLI，无法独立调用 ${req.model}。${AGY_INSTALL_HINT}`,
      );
    }

    const resolvedModel = resolveAgyModelSlug(req.model, req.effort, config);
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(agyPath);
    const useStdin = isWinCmd || req.prompt.length > 10_000;
    const eff = resolveEffectivePermissions(config.permissions);
    const promptArg = useStdin
      ? 'Follow the prompt provided on stdin strictly and concisely.'
      : req.prompt;
    const args = buildAgyExecArgs(resolvedModel, req.effort, promptArg, config);

    const started = Date.now();
    try {
      const { resultPromise } = spawnBinary(agyPath, args, {
        cwd: eff.workingDir && fs.existsSync(eff.workingDir) ? eff.workingDir : undefined,
        stdinText: useStdin ? req.prompt : '',
        timeoutMs: req.timeoutMs ?? 180_000,
      });
      const { stdout, stderr, exitCode } = await resultPromise;
      const durationMs = Date.now() - started;

      const parsedText = extractAgyOutput(stdout);
      if (exitCode !== 0 && !parsedText) {
        const errDetail = stderr.trim() || stdout.trim() || `exit code ${exitCode}`;
        const isAuth = /login|unauth|auth|credential|sign in/i.test(errDetail);
        throw new RunnerError(
          isAuth ? 'UNAUTHENTICATED' : 'EXECUTION_FAILED',
          'gemini',
          `Antigravity CLI 调用失败 (${resolvedModel}): ${errDetail.slice(0, 400)}`,
        );
      }

      return {
        text: parsedText || stdout.trim(),
        durationMs,
        resolvedModel,
      };
    } catch (err) {
      if (err instanceof RunnerError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      const code = /timed out/i.test(msg) ? 'TIMEOUT' : 'EXECUTION_FAILED';
      throw new RunnerError(code, 'gemini', `Antigravity CLI 执行异常 (${resolvedModel}): ${msg}`);
    }
  }
}

export function extractAgyOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const candidate =
      parsed.response ?? parsed.text ?? parsed.result ?? parsed.content ?? parsed.output ?? parsed.message;
    if (typeof candidate === 'string') {
      return candidate.trim();
    }
    if (Array.isArray(candidate)) {
      return candidate
        .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
        .join('\n')
        .trim();
    }
    return trimmed;
  } catch {
    return trimmed;
  }
}
