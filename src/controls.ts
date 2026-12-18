import {
  BALANCED_PRESET_RUBRIC,
  DEFAULT_QUALITY_POLICY,
  QualityPolicy,
  buildStageDirectives,
  needsFinalOutputReview,
  needsUnifiedEditor,
  normalizeQualityPolicy,
} from './quality.js';
export { needsFinalOutputReview, needsUnifiedEditor };
import { Preview } from './preview.js';
import { resolveEffectivePermissions, withReadOnlyPermissions } from './types.js';
import { randomUUID } from 'node:crypto';
import { ConfigStore, resolveWorkspaceHash } from './config-store.js';
import { getDualQuotas } from './quota.js';
import { ModelRunner, RunModelRequest } from './runners.js';
import { OrchestratorConfig, normalizeConfig } from './types.js';
import fs from 'node:fs';
import path from 'node:path';

export const defaults: {
  calls: number;
  minutes: number;
  quotaFloor: number;
  repeatLimit: number;
  rubric: string;
  retention: number;
} & QualityPolicy = {
  calls: 24,
  minutes: 15,
  quotaFloor: 0,
  repeatLimit: 3,
  retention: 0,
  ...DEFAULT_QUALITY_POLICY,
};
export type Policy = typeof defaults;
export function policy(raw: Partial<Policy> = {}): Policy {
  const num = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : fallback;
  const qp = normalizeQualityPolicy(raw);
  return {
    ...qp,
    calls: num(raw.calls, 1, 100, defaults.calls),
    minutes: num(raw.minutes, 1, 120, defaults.minutes),
    quotaFloor: num(raw.quotaFloor, 0, 99, 0),
    repeatLimit: num(raw.repeatLimit, 0, 10, defaults.repeatLimit),
    retention: num(raw.retention, 0, 365, 0),
  };
}

export function estimate(c: OrchestratorConfig, pol?: Partial<Policy>) {
  if (!c.orchestratorEnabled) return 1;
  const q = pol ? normalizeQualityPolicy(pol) : undefined;
  let minCalls: number;
  if (c.orchestratorTopology === 'single') {
    minCalls = 3; // Planner EXECUTE + Executor DONE + Planner DONE
  } else if (c.dualSelectionMode === 'compare') {
    minCalls = 6; // 3 x 2 isolated branches
  } else if (c.dualSelectionMode === 'supervise') {
    minCalls = 4; // B->b 3 calls + Supervisor gate 1 call
  } else {
    minCalls = q && !q.finalOutputReview ? 6 : 11; // Joint plan/synth/review + Exec C (+ verify cycle)
  }
  if (!q) return minCalls;
  if (needsUnifiedEditor(c, q)) {
    minCalls += 1 + (q.factVerification ? 1 : 0);
  }
  return minCalls;
}

// Budget baseline check for 1 complete relay cycle (safety cap Max calls guards unbounded loops).
export function planRun(config: OrchestratorConfig, calls: number, pol?: Partial<Policy>) {
  const requested = estimate(config, pol);
  if (requested <= calls) return { config, requested };
  return {
    config,
    requested,
    blocked: true,
    warning: 'Call limit too low for minimum relay cycle. Increase Max calls to ' + requested + ' or simplify routing.',
  };
}

// Profiles never restore permissions, the active switch or a saved directory.
function routing(c: OrchestratorConfig) {
  const {
    normal,
    orchestratorEnabled,
    orchestratorTopology,
    dualSelectionMode,
    singleOrchestrator,
    dualOrchestrator,
    decisionOrder,
    decisionModels,
    executionModels,
    decisionMode,
    maxRounds,
    executionStrategy,
  } = c;
  return {
    normal,
    orchestratorEnabled,
    orchestratorTopology,
    dualSelectionMode,
    singleOrchestrator,
    dualOrchestrator,
    decisionOrder,
    decisionModels,
    executionModels,
    decisionMode,
    maxRounds,
    executionStrategy,
  };
}
interface Profile { name: string; route: ReturnType<typeof routing>; limits: Policy }
export class Workspace {
  file: string;
  profiles: Profile[] = [];
  limits = policy();
  constructor(private store: ConfigStore, scope?: string) {
    this.file = path.join(store.dataDir, 'controls-' + resolveWorkspaceHash(scope) + '.json');
    if (fs.existsSync(this.file)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            !data.limits || typeof data.limits !== 'object' || Array.isArray(data.limits) ||
            typeof data.limits.calls !== 'number') throw new Error();
        const limits = policy(data.limits);
        if (!Object.keys(data.limits).every(k =>
              Object.hasOwn(defaults, k) && data.limits[k] === limits[k as keyof Policy]) ||
            !Array.isArray(data.profiles) ||
            !data.profiles.every((p: Profile) => typeof p?.name === 'string' && p.route && p.limits))
          throw new Error();
        this.limits = limits;
        this.profiles = data.profiles.map((p: Profile) => ({ ...p, limits: policy(p.limits) }));
      } catch {
        throw new Error('Invalid workspace controls. Restore ' + path.basename(this.file) + ' before running.');
      }
    }
  }
  change(action: string, name: string, limits: Partial<Policy>) {
    const config = this.store.loadConfig();
    const existing = this.profiles.find(p => p.name === name);
    if (action === 'balanced') {
      this.store.saveConfig(normalizeConfig({
        ...config,
        orchestratorEnabled: true,
        orchestratorTopology: 'dual',
        dualSelectionMode: 'auto',
        dualOrchestrator: {
          ...config.dualOrchestrator,
          supervise: {
            supervisor: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'high' },
            planner: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
            executor: { provider: 'gemini', model: 'Gemini 4 Hydrogen', effort: 'medium' },
          },
        },
        decisionOrder: ['gpt', 'gemini'],
        decisionMode: 'supervise',
        maxRounds: 2,
      }));
      this.limits = policy({
        ...this.limits,
        ...limits,
        calls: Math.max(this.limits.calls, 24),
        repeatLimit: 2,
        retention: this.limits.retention,
        rolePromptsEnabled: true,
        finalOutputReview: true,
        unifiedEditor: true,
        factVerification: true,
        conciseness: 'balanced',
        severityGate: 'blockers_only',
        protectCreativity: true,
        rubric: BALANCED_PRESET_RUBRIC,
      });
    } else if (action === 'save') {
      this.limits = policy(limits);
      if (name) {
        if (!existing && this.profiles.length >= 12) throw new Error('Maximum 12 profiles.');
        this.profiles = this.profiles.filter(p => p !== existing);
        this.profiles.push({ name, route: routing(config), limits: this.limits });
      }
    } else {
      if (!existing) throw new Error('Select a saved profile.');
      if (action === 'load') {
        this.store.saveConfig({ ...config, ...routing(normalizeConfig(existing.route)) });
        this.limits = policy({ ...existing.limits, retention: this.limits.retention });
      } else if (action === 'delete') this.profiles = this.profiles.filter(p => p !== existing);
      else throw new Error('Unknown profile action.');
    }
    this.store.ensureDir();
    const tmp = this.file + '.' + randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ limits: this.limits, profiles: this.profiles }), {mode: 0o600});
    fs.renameSync(tmp, this.file);
  }
}

export interface Activity {
  stage: string; provider: string; model: string; started: number; elapsed?: number; status: string;
}
export class Session implements ModelRunner {
  id = randomUUID();
  started = Date.now();
  status = 'Running';
  events: Activity[] = [];
  controller = new AbortController();
  timer: NodeJS.Timeout;
  private detach?: () => void;
  private pendingQuota?: ReturnType<typeof getDualQuotas>;
  constructor(readonly store: ConfigStore, readonly limits: Policy, readonly inner: ModelRunner,
    readonly scope: string, signal?: AbortSignal, readonly source?: string) {
    this.timer = setTimeout(() => this.stop('Time limit reached'), limits.minutes * 60_000);
    this.timer.unref();
    if (signal?.aborted) this.stop();
    else if (signal) {
      const cancel = () => this.stop();
      signal.addEventListener('abort', cancel, {once:true});
      this.detach = () => signal.removeEventListener('abort', cancel);
    }
  }
  preview?: Preview;
  private waiting?: Promise<void>;
  private accept?: () => void;
  private plan?: string;
  private token = randomUUID();
  panel() {
    return { approval: this.accept ? { token:this.token, plan:this.plan, source:this.source } : undefined,
      patch:this.preview?.view() };
  }
  approve(token: unknown) {
    if (!this.running || !this.accept || token !== this.token) throw new Error('Approval expired.');
    this.accept();
    this.accept = undefined;
    this.plan = undefined;
  }
  private async prepare(req: RunModelRequest, config: OrchestratorConfig) {
    const p = resolveEffectivePermissions(config.permissions);
    const writable = req.provider === 'gpt' ? p.gptSandbox !== 'read-only' : p.geminiMode !== 'plan-sandbox';
    if (writable && !this.preview) {
      if (!this.source) {
        return withReadOnlyPermissions(config);
      }
      if (this.source.includes('|')) {
        throw new Error('Select a single Git working directory first.');
      }
      this.preview = new Preview(this.source);
      this.plan = req.prompt;
      this.waiting = new Promise<void>((resolve,reject)=>{
        this.accept = resolve;
        this.controller.signal.addEventListener('abort',()=>reject(this.controller.signal.reason),{once:true});
      });
    }
    if (!this.preview) return config;
    await this.waiting;
    this.controller.signal.throwIfAborted();
    const workingDir = this.preview.checkout();
    // Never request unsandboxed/full permissions for a preview run.
    return { ...config, permissions: {
      ...config.permissions, workingDir, customOverride:true,
      gptSandbox: p.gptSandbox === 'read-only' ? 'read-only' as const : 'workspace-write' as const,
      geminiMode: p.geminiMode === 'plan-sandbox' ? 'plan-sandbox' as const : 'accept-edits-sandbox' as const,
    } };
  }
  get running() { return this.status === 'Running'; }
  stop(reason = 'Cancelled') {
    if (!this.running) return;
    this.status = reason;
    clearTimeout(this.timer);
    this.detach?.();
    this.controller.abort(new Error(reason));
    this.accept = undefined;
    this.plan = undefined;
    try { this.preview?.cleanup(); } catch { console.error('[bimo] Temporary preview cleanup failed.'); }
  }
  finish(ok: boolean, report?: string) {
    this.controller.signal.throwIfAborted();
    this.preview?.capture(ok);
    clearTimeout(this.timer);
    this.detach?.();
    if (this.running) this.status = ok ? 'Completed' : 'Review required';
    this.report = report;
  }
  report?: string;
  private pendingInterjections: string[] = [];
  interject(message: unknown): void {
    if (!this.running) throw new Error('Start a run before interjecting.');
    const trimmed = typeof message === 'string' ? message.trim().slice(0, 1200) : '';
    if (!trimmed) throw new Error('Enter an instruction before interjecting.');
    this.pendingInterjections.push(trimmed);
    this.events.push({
      stage: 'User interjection',
      provider: 'user',
      model: 'User',
      started: Date.now(),
      elapsed: 0,
      status: 'Queued',
    });
  }
  drainInterjections(): string[] {
    if (this.pendingInterjections.length === 0) return [];
    const out = this.pendingInterjections.splice(0, this.pendingInterjections.length);
    for (const ev of this.events) {
      if (ev.stage === 'User interjection' && ev.status === 'Queued') {
        ev.status = 'Applied';
      }
    }
    return out;
  }
  forget() {
    if (this.running) throw new Error('Stop the active run first.');
    this.report = undefined;
    this.events = [];
    this.plan = undefined;
    this.waiting = undefined;
    this.pendingInterjections = [];
  }
  snapshot() {
    return { id: this.id, started: this.started, status: this.status, events: this.events,
      budget: this.limits.calls, running: this.running, hasReport: !!this.report,
      queuedInterjections: this.pendingInterjections.length };
  }
  private modelCallCount() {
    return this.events.filter((e) => e.provider !== 'user').length;
  }
  async run(req: RunModelRequest, config: OrchestratorConfig, ceiling = config) {
    const signal = this.controller.signal;
    signal.throwIfAborted();
    if (!this.running) throw new Error('Session closed.');
    if (this.modelCallCount() >= this.limits.calls) {
      this.stop('Call budget reached');
      signal.throwIfAborted();
    }
    if (this.limits.quotaFloor) {
      this.pendingQuota ??= getDualQuotas(this.store).finally(() => { this.pendingQuota = undefined; });
      const q = (await this.pendingQuota)[req.provider];
      signal.throwIfAborted();
      const windows = [q.fiveHour, q.weekly].filter(w => w !== null);
      if (q.status !== 'ok' || !windows.length ||
          windows.some(w => !Number.isFinite(w.remainingPercent) || w.remainingPercent <= this.limits.quotaFloor)) {
        this.stop('Quota low or unavailable');
        signal.throwIfAborted();
      }
    }
    const prepared = await this.prepare(req,config);
    if (!this.store.loadConfig().active) this.stop('BiMo switched off');
    signal.throwIfAborted();
    // No await between checking and reserving the next slot, including parallel branches.
    if (this.modelCallCount() >= this.limits.calls) {
      this.stop('Call budget reached');
      signal.throwIfAborted();
    }
    const event: Activity = { stage: req.stage ?? 'Direct', provider: req.provider,
      model: req.model, started: Date.now(), status: 'Running' };
    this.events.push(event);
    try {
      const extra = buildStageDirectives(req.provider, event.stage, this.limits);
      const result = await this.inner.run({ ...req, prompt: req.prompt + extra, signal }, prepared, prepared === config ? ceiling : prepared);
      signal.throwIfAborted();
      event.status = 'Done';
      return result;
    } catch (e) {
      event.status = signal.aborted ? 'Stopped' : 'Failed';
      this.stop('Call failed');
      throw e;
    } finally {
      event.elapsed = Date.now() - event.started;
    }
  }
}
