import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_CONFIG,
  DualQuotaSnapshot,
  OrchestratorConfig,
  RunRecord,
  normalizeConfig,
} from './types.js';

const MAX_HISTORY_RECORDS = 50;

export function resolveDataDir(cliArg?: string): string {
  if (cliArg && cliArg.trim().length > 0) {
    return path.resolve(cliArg.trim());
  }
  const envDir = process.env.BIMO_DATA_DIR || process.env.DUAL_ORCHESTRATOR_DATA_DIR;
  if (envDir && envDir.trim().length > 0) {
    return path.resolve(envDir.trim());
  }
  return path.join(os.homedir(), '.bimo');
}

function sleepSync(ms: number): void {
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback wait
    }
  }
}

function withFileLock<T>(lockPath: string, fn: () => T): T {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true });
  const staleMs = 10_000;
  let fd: number | null = null;

  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // lock released concurrently
      }
      sleepSync(10);
    }
  }

  if (fd === null) {
    throw new Error(`Timed out acquiring lock: ${path.basename(lockPath)}`);
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function atomicWriteJson(filePath: string, payload: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function resolveWorkspaceHash(workingDir?: string): string {
  const base =
    workingDir && workingDir.trim().length > 0
      ? path.resolve(workingDir.trim())
      : process.cwd();
  const normalized = process.platform === 'win32' ? base.toLowerCase() : base;
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 12);
}

export class ConfigStore {
  public readonly dataDir: string;
  public readonly configPath: string;
  public readonly quotaCachePath: string;
  public readonly historyPath: string;
  public readonly legacyHistoryPath: string;

  constructor(dataDir?: string) {
    this.dataDir = resolveDataDir(dataDir);
    this.configPath = path.join(this.dataDir, 'config.json');
    this.quotaCachePath = path.join(this.dataDir, 'quota-cache.json');
    this.historyPath = this.getHistoryPath();
    this.legacyHistoryPath = path.join(this.dataDir, 'history.jsonl');
  }

  public getHistoryPath(workingDir?: string): string {
    return path.join(this.dataDir, `history-${resolveWorkspaceHash(workingDir)}.jsonl`);
  }

  public ensureDir(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
  }

  public loadConfig(): OrchestratorConfig {
    try {
      if (!fs.existsSync(this.configPath)) {
        const legacyPath = path.join(os.homedir(), '.dual-orchestrator', 'config.json');
        if (
          this.dataDir === path.join(os.homedir(), '.bimo') &&
          fs.existsSync(legacyPath)
        ) {
          try {
            const legacyRaw = fs.readFileSync(legacyPath, 'utf8');
            const migrated = normalizeConfig(JSON.parse(legacyRaw) as Partial<OrchestratorConfig>);
            this.saveConfig(migrated);
            return migrated;
          } catch {
            // ignore legacy migration error
          }
        }
        const normalized = normalizeConfig(DEFAULT_CONFIG);
        this.saveConfig(normalized);
        return normalized;
      }
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<OrchestratorConfig>;
      return normalizeConfig(parsed);
    } catch (err) {
      console.error('[bimo] Failed to load config.json, falling back to safe Off state:', err);
      return normalizeConfig({ ...DEFAULT_CONFIG, active: false });
    }
  }

  public saveConfig(input: Partial<OrchestratorConfig>): OrchestratorConfig {
    const normalized = normalizeConfig(input);
    atomicWriteJson(this.configPath, normalized);
    return normalized;
  }

  public loadQuotaCache(): DualQuotaSnapshot | null {
    try {
      if (!fs.existsSync(this.quotaCachePath)) {
        return null;
      }
      const raw = fs.readFileSync(this.quotaCachePath, 'utf8');
      const parsed = JSON.parse(raw) as DualQuotaSnapshot;
      if (parsed && typeof parsed.fetchedAt === 'number' && parsed.gpt && parsed.gemini) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  public saveQuotaCache(snapshot: DualQuotaSnapshot): void {
    try {
      atomicWriteJson(this.quotaCachePath, snapshot);
    } catch (err) {
      console.error('[bimo] Failed to save quota cache:', err);
    }
  }

  public appendRun(record: RunRecord, workingDir?: string): void {
    try {
      this.ensureDir();
      const targetPath = this.getHistoryPath(workingDir);
      withFileLock(`${targetPath}.lock`, () => {
        const existing = this.loadAllRunsRaw(workingDir);
        existing.push(record);
        const trimmed = existing.slice(-MAX_HISTORY_RECORDS);
        const body =
          trimmed.map((item) => JSON.stringify(item)).join('\n') +
          (trimmed.length > 0 ? '\n' : '');
        const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpPath, body, 'utf8');
        fs.renameSync(tmpPath, targetPath);
      });
    } catch (err) {
      console.error('[bimo] Failed to append run history:', err);
    }
  }

  public loadRecentRuns(limit = 10, workingDir?: string): RunRecord[] {
    const all = this.loadAllRunsRaw(workingDir);
    if (all.length === 0) return [];
    return all.slice(-Math.max(1, limit)).reverse();
  }

  public getHistoryCount(workingDir?: string): number {
    return this.loadAllRunsRaw(workingDir).length;
  }

  public clearHistory(workingDir?: string): boolean {
    try {
      const targetPath = this.getHistoryPath(workingDir);
      return withFileLock(`${targetPath}.lock`, () => {
        if (fs.existsSync(targetPath)) {
          fs.unlinkSync(targetPath);
        }
        return !fs.existsSync(targetPath);
      });
    } catch (err) {
      console.error('[bimo] Failed to clear run history:', err);
      return false;
    }
  }

  public hasLegacyHistory(): boolean {
    return fs.existsSync(this.legacyHistoryPath);
  }

  public clearLegacyHistory(): boolean {
    try {
      return withFileLock(`${this.legacyHistoryPath}.lock`, () => {
        if (fs.existsSync(this.legacyHistoryPath)) {
          fs.unlinkSync(this.legacyHistoryPath);
        }
        return !fs.existsSync(this.legacyHistoryPath);
      });
    } catch (err) {
      console.error('[bimo] Failed to clear legacy run history:', err);
      return false;
    }
  }

  private loadAllRunsRaw(workingDir?: string): RunRecord[] {
    try {
      const targetPath = this.getHistoryPath(workingDir);
      if (!fs.existsSync(targetPath)) {
        return [];
      }
      const lines = fs
        .readFileSync(targetPath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);

      const records: RunRecord[] = [];
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as RunRecord;
          if (parsed && typeof parsed.runId === 'string') {
            records.push(parsed);
          }
        } catch {
          // Ignore malformed line
        }
      }
      return records;
    } catch {
      return [];
    }
  }
}
