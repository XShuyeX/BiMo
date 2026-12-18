import { DPAPI_TIMEOUT_MS, seal, unseal } from './privacy.js';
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

// Both unprotect and protect may run under this lock. Wait without blocking MCP.
async function withFileLock<T>(file: string, fn: () => T): Promise<T> {
  fs.mkdirSync(path.dirname(file), {recursive:true});
  const staleMs = 2 * DPAPI_TIMEOUT_MS + 30_000;
  const deadline = Date.now() + staleMs + 5000;
  const owner = process.pid + ':' + crypto.randomUUID();
  for (let delay = 10; ; delay = Math.min(250, delay * 2)) {
    try {
      fs.writeFileSync(file, owner, {flag:'wx', mode:0o600});
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) throw new Error('History is busy. Try again later.');
      try {
        const prev = fs.readFileSync(file,'utf8');
        if (Date.now() - fs.statSync(file).mtimeMs > staleMs) {
          const pid = Number(prev.split(':')[0]);
          let alive = Number.isSafeInteger(pid) && pid > 0;
          if (alive) {
            try { process.kill(pid, 0); }
            catch (e) { alive = (e as NodeJS.ErrnoException).code !== 'ESRCH'; }
          }
          if (!alive && fs.readFileSync(file,'utf8') === prev) fs.unlinkSync(file);
        }
      } catch { /* Another process may be releasing the lock. */ }
      await new Promise(resolve => setTimeout(resolve, delay + Math.random() * delay));
    }
  }
  try {
    return fn();
  } finally {
    try { if (fs.readFileSync(file,'utf8') === owner) fs.unlinkSync(file); }
    catch { console.error('[bimo] Could not release history lock.'); }
  }
}

// Missing optional fields may come from older versions. Never coerce a malformed
// switch, provider or permission into an active route.
function checkedConfig(value: unknown): OrchestratorConfig {
  const invalid = () => { throw new Error('Invalid BiMo configuration. Check config.json.'); };
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      typeof (value as OrchestratorConfig).active !== 'boolean') return invalid();
  const config = normalizeConfig(value);
  function check(raw: unknown, normalized: unknown) {
    if (Array.isArray(normalized)) {
      if (JSON.stringify(raw) !== JSON.stringify(normalized)) invalid();
    } else if (normalized && typeof normalized === 'object') {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return invalid();
      for (const [key, expected] of Object.entries(normalized)) {
        if (Object.hasOwn(raw, key)) check((raw as Record<string, unknown>)[key], expected);
      }
    } else if ((typeof raw === 'string' ? raw.trim() : raw) !== normalized) invalid();
  }
  check(value, config);
  if (Object.values((value as OrchestratorConfig).modelAliases ?? {}).some(v => typeof v !== 'string' || !v.trim())) invalid();
  return config;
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
          return this.saveConfig(checkedConfig(JSON.parse(fs.readFileSync(legacyPath,'utf8'))));
        }
        const normalized = normalizeConfig(DEFAULT_CONFIG);
        this.saveConfig(normalized);
        return normalized;
      }
      const raw = fs.readFileSync(this.configPath, 'utf8');
      return checkedConfig(JSON.parse(raw));
    } catch (err) {
      console.error('[bimo] Invalid configuration. Routing disabled.');
      return normalizeConfig({ ...DEFAULT_CONFIG, active: false });
    }
  }

  public saveConfig(input: Partial<OrchestratorConfig>): OrchestratorConfig {
    if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.keys(input).length)
      throw new Error('Missing configuration.');
    const normalized = checkedConfig(Object.hasOwn(input,'active') ? input : { ...this.loadConfig(), ...input });
    if (fs.existsSync(this.configPath)) {
      const raw = fs.readFileSync(this.configPath,'utf8');
      try { checkedConfig(JSON.parse(raw)); }
      catch { fs.writeFileSync(this.configPath + '.invalid-' + crypto.randomUUID(), raw, {flag:'wx', mode:0o600}); }
    }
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

  private historyCache?: { path: string; body: string; plain: string };

  private readRecords(file: string, strict = false): RunRecord[] {
    if (!fs.existsSync(file)) return [];
    const body = fs.readFileSync(file,'utf8');
    const cached = this.historyCache;
    const plain = cached?.path === file && cached.body === body ? cached.plain : unseal(body);
    this.historyCache = {path:file,body,plain};
    const records: RunRecord[] = [];
    for (const line of plain.split(/\r?\n/).filter(x=>x.trim())) {
      try {
        const item = JSON.parse(line);
        if (typeof item?.runId !== 'string') throw new Error();
        records.push(item);
      } catch {
        if (strict) throw new Error('Unreadable history retained. No records overwritten.');
      }
    }
    return records;
  }
  private writeRecords(file: string, records: RunRecord[]) {
    const plain = records.map(item=>JSON.stringify(item)).join('\n')+'\n';
    const body = seal(plain);
    const tmp = file + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(tmp,body,{mode:0o600, flag:'wx'});
    fs.renameSync(tmp,file);
    this.historyCache = {path:file,body,plain};
  }
  public async maintainHistory(scope: string | undefined, days: number, encryptExisting = false) {
    const file = this.getHistoryPath(scope);
    if (!fs.existsSync(file) || (!days && !encryptExisting)) return;
    if (!Number.isInteger(days) || days < 0 || days > 365) throw new Error('Invalid retention.');
    await withFileLock(file+'.lock',()=>{
      if (!fs.existsSync(file)) return;
      const all = this.readRecords(file,true);
      const keep = all.filter(r=> !days || !Number.isFinite(r.timestamp) || r.timestamp >= Date.now()-days*86400000);
      if (keep.length !== all.length || encryptExisting) this.writeRecords(file, keep);
    });
  }

  public async appendRun(record: RunRecord, workingDir?: string): Promise<void> {
    try {
      this.ensureDir();
      const targetPath = this.getHistoryPath(workingDir);
      await withFileLock(`${targetPath}.lock`, () => {
        const existing = this.readRecords(targetPath,true);
        this.writeRecords(targetPath, [...existing,record].slice(-MAX_HISTORY_RECORDS));
      });
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Windows history protection')) throw err;
      throw new Error('History could not be protected or saved. No plaintext fallback.');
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

  public async clearHistory(workingDir?: string): Promise<boolean> {
    try {
      const targetPath = this.getHistoryPath(workingDir);
      return await withFileLock(`${targetPath}.lock`, () => {
        if (fs.existsSync(targetPath)) {
          fs.unlinkSync(targetPath);
        }
        this.historyCache = undefined;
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

  public async clearLegacyHistory(): Promise<boolean> {
    try {
      return await withFileLock(`${this.legacyHistoryPath}.lock`, () => {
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
    return this.readRecords(this.getHistoryPath(workingDir));
  }
}
