export type ProviderId = 'gpt' | 'gemini';

export type DecisionMode = 'collaborate' | 'compare' | 'supervise';

export type ExecutionStrategy = 'split' | 'compare';

export type PermissionPreset = 'read-only' | 'workspace-write' | 'auto-sandbox' | 'full-access';

export type GptPermissionMode =
  | 'read-only'
  | 'workspace-write'
  | 'approve-for-me'
  | 'danger-full-access';

export type GeminiPermissionMode =
  | 'plan-sandbox'
  | 'accept-edits-sandbox'
  | 'auto-sandbox'
  | 'skip-permissions';

export interface PermissionConfig {
  preset: PermissionPreset;
  customOverride: boolean;
  gptSandbox: GptPermissionMode;
  geminiMode: GeminiPermissionMode;
  workingDir: string;
}

export interface ModelSpec {
  id: string;
  label: string;
  provider: ProviderId;
  roleHint: 'decision' | 'execution';
  efforts: string[];
  defaultEffort: string;
}

export const MODEL_CATALOG: Record<string, ModelSpec> = {
  'gpt-6.3-astra': {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3 Astra',
    provider: 'gpt',
    roleHint: 'decision',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    defaultEffort: 'medium',
  },
  'gpt-6.2-sol': {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    provider: 'gpt',
    roleHint: 'decision',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    defaultEffort: 'medium',
  },
  'gpt-6.1-terra': {
    id: 'gpt-6.1-terra',
    label: 'GPT-6.1 Terra',
    provider: 'gpt',
    roleHint: 'execution',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    defaultEffort: 'low',
  },
  'gpt-6-luna': {
    id: 'gpt-6-luna',
    label: 'GPT-6 Luna',
    provider: 'gpt',
    roleHint: 'execution',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
  },
  'Gemini 4 Neon': {
    id: 'Gemini 4 Neon',
    label: 'Gemini 4 Neon',
    provider: 'gemini',
    roleHint: 'decision',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
  },
  'Gemini 4 Carbon': {
    id: 'Gemini 4 Carbon',
    label: 'Gemini 4 Carbon',
    provider: 'gemini',
    roleHint: 'decision',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  'Gemini 4 Hydrogen': {
    id: 'Gemini 4 Hydrogen',
    label: 'Gemini 4 Hydrogen',
    provider: 'gemini',
    roleHint: 'execution',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'medium',
  },
};

export const DECISION_MODELS_BY_PROVIDER: Record<ProviderId, string[]> = {
  gpt: ['gpt-6.3-astra', 'gpt-6.2-sol'],
  gemini: ['Gemini 4 Neon', 'Gemini 4 Carbon'],
};

export const EXECUTION_MODELS_BY_PROVIDER: Record<ProviderId, string[]> = {
  gpt: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
  gemini: ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen'],
};

export const NORMAL_MODELS_BY_PROVIDER: Record<ProviderId, string[]> = {
  gpt: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
  gemini: ['Gemini 4 Neon', 'Gemini 4 Carbon', 'Gemini 4 Hydrogen'],
};

export const DEFAULT_PERMISSIONS: PermissionConfig = {
  preset: 'read-only',
  customOverride: false,
  gptSandbox: 'read-only',
  geminiMode: 'plan-sandbox',
  workingDir: '',
};

export const PERMISSION_LABELS: Record<PermissionPreset, string> = {
  'read-only': 'Read-only',
  'workspace-write': 'Workspace',
  'auto-sandbox': 'Auto',
  'full-access': 'Full',
};

const PRESET_PROVIDER_MAP: Record<
  PermissionPreset,
  { gptSandbox: GptPermissionMode; geminiMode: GeminiPermissionMode }
> = {
  'read-only': { gptSandbox: 'read-only', geminiMode: 'plan-sandbox' },
  'workspace-write': { gptSandbox: 'workspace-write', geminiMode: 'accept-edits-sandbox' },
  'auto-sandbox': { gptSandbox: 'approve-for-me', geminiMode: 'auto-sandbox' },
  'full-access': { gptSandbox: 'danger-full-access', geminiMode: 'skip-permissions' },
};

export function resolveEffectivePermissions(perms: PermissionConfig): {
  gptSandbox: GptPermissionMode;
  geminiMode: GeminiPermissionMode;
  workingDir: string;
} {
  if (perms.customOverride) {
    return {
      gptSandbox: perms.gptSandbox,
      geminiMode: perms.geminiMode,
      workingDir: perms.workingDir.trim(),
    };
  }
  const mapped = PRESET_PROVIDER_MAP[perms.preset] ?? PRESET_PROVIDER_MAP['read-only'];
  return {
    gptSandbox: mapped.gptSandbox,
    geminiMode: mapped.geminiMode,
    workingDir: perms.workingDir.trim(),
  };
}

export interface NormalSelection {
  provider: ProviderId;
  model: string;
  effort: string;
}

export interface SlotConfig {
  enabled: boolean;
  model: string;
  effort: string;
}

export type DecisionOrder = ['gpt', 'gemini'] | ['gemini', 'gpt'];

export type OrchestratorTopology = 'single' | 'dual';

export type DualSelectionMode = 'auto' | DecisionMode;

export interface ModelSlot {
  provider: ProviderId;
  model: string;
  effort: string;
}

export interface RelayPairConfig {
  planner: ModelSlot;
  executor: ModelSlot;
}

export interface CollaborateConfig {
  decisionA: ModelSlot;
  decisionB: ModelSlot;
  executor: ModelSlot;
}

export interface CompareConfig {
  branchA: RelayPairConfig;
  branchB: RelayPairConfig;
}

export interface SuperviseConfig {
  supervisor: ModelSlot;
  planner: ModelSlot;
  executor: ModelSlot;
}

export interface DualOrchestratorConfig {
  collaborate: CollaborateConfig;
  compare: CompareConfig;
  supervise: SuperviseConfig;
}

export const ALL_DECISION_MODEL_IDS: string[] = [
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'Gemini 4 Neon',
  'Gemini 4 Carbon',
];

export const ALL_EXECUTION_MODEL_IDS: string[] = [
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
  'Gemini 4 Neon',
  'Gemini 4 Carbon',
  'Gemini 4 Hydrogen',
];

export interface OrchestratorConfig {
  active: boolean;
  orchestratorEnabled: boolean;
  orchestratorTopology: OrchestratorTopology;
  dualSelectionMode: DualSelectionMode;
  lockOrchestration: boolean;
  saveHistory: boolean;
  normal: NormalSelection;
  singleOrchestrator: RelayPairConfig;
  dualOrchestrator: DualOrchestratorConfig;
  decisionOrder: DecisionOrder;
  decisionModels: Record<ProviderId, SlotConfig>;
  decisionMode: DecisionMode;
  maxRounds: number;
  executionModels: Record<ProviderId, SlotConfig>;
  executionStrategy: ExecutionStrategy;
  permissions: PermissionConfig;
  modelAliases: Record<string, string>;
}

export type ClearHistoryScope = 'current' | 'legacy' | 'all';

export const MAX_CONTEXT_BRIEF_CHARS = 300;
export const MIN_REVIEW_ROUNDS = 1;
export const MAX_REVIEW_ROUNDS = 10;
export const MIN_SUPERVISE_EXEC_ROUNDS = 2;

export const DEFAULT_CONFIG: OrchestratorConfig = {
  active: true,
  orchestratorEnabled: false,
  orchestratorTopology: 'dual',
  dualSelectionMode: 'auto',
  lockOrchestration: true,
  saveHistory: false,
  normal: {
    provider: 'gpt',
    model: 'gpt-6.3-astra',
    effort: 'medium',
  },
  singleOrchestrator: {
    planner: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'medium' },
    executor: { provider: 'gpt', model: 'gpt-6.2-sol', effort: 'high' },
  },
  dualOrchestrator: {
    collaborate: {
      decisionA: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'high' },
      decisionB: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
      executor: { provider: 'gemini', model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
    compare: {
      branchA: {
        planner: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'high' },
        executor: { provider: 'gpt', model: 'gpt-6.2-sol', effort: 'medium' },
      },
      branchB: {
        planner: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
        executor: { provider: 'gemini', model: 'Gemini 4 Hydrogen', effort: 'medium' },
      },
    },
    supervise: {
      supervisor: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'high' },
      planner: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
      executor: { provider: 'gemini', model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
  },
  decisionOrder: ['gpt', 'gemini'],
  decisionModels: {
    gpt: {
      enabled: true,
      model: 'gpt-6.3-astra',
      effort: 'medium',
    },
    gemini: {
      enabled: true,
      model: 'Gemini 4 Neon',
      effort: 'high',
    },
  },
  decisionMode: 'collaborate',
  maxRounds: 2,
  executionModels: {
    gpt: {
      enabled: false,
      model: 'gpt-6.2-sol',
      effort: 'medium',
    },
    gemini: {
      enabled: true,
      model: 'Gemini 4 Hydrogen',
      effort: 'medium',
    },
  },
  executionStrategy: 'split',
  permissions: { ...DEFAULT_PERMISSIONS },
  modelAliases: {},
};

export interface QuotaWindow {
  usedPercent: number;
  remainingPercent: number;
  windowMins: number;
  resetsAt: number | null;
}

export type QuotaStatus = 'ok' | 'not_installed' | 'unauthenticated' | 'error';

export interface ProviderQuota {
  provider: ProviderId;
  status: QuotaStatus;
  planType: string | null;
  fiveHour: QuotaWindow | null;
  weekly: QuotaWindow | null;
  message?: string;
  updatedAt: number;
}

export interface DualQuotaSnapshot {
  gpt: ProviderQuota;
  gemini: ProviderQuota;
  fetchedAt: number;
}

export interface BinaryStatus {
  installed: boolean;
  path: string | null;
  version: string | null;
  installHint?: string;
}

export interface EnvStatus {
  codex: BinaryStatus;
  agy: BinaryStatus;
  checkedAt: number;
}

export interface ExecutionStepTrace {
  stage: 'normal' | 'decision' | 'execution' | 'supervise_gate';
  provider: ProviderId;
  model: string;
  effort: string;
  role: string;
  round: number;
  durationMs: number;
  summary: string;
}

export interface DeliverableItem {
  id: string;
  title: string;
  providerLabel: string;
  model: string;
  effort: string;
  content: string;
}

export type ConsensusStatus = 'CONSENSUS' | 'DISAGREEMENT' | 'ARBITRATED' | 'INVALID';

export interface OrchestrationResult {
  warnings?: string[];
  interrupted?: string;
  runId: string;
  timestamp: number;
  topology: string;
  orchestratorEnabled: boolean;
  decisionMode: DecisionMode | 'single';
  executionStrategy: ExecutionStrategy | 'single' | 'none';
  approved: boolean | null;
  consensusStatus?: ConsensusStatus;
  proposalId?: string;
  roundsUsed?: number;
  maxRounds?: number;
  reviewerComment?: string;
  deliverables: DeliverableItem[];
  steps: ExecutionStepTrace[];
  totalDurationMs: number;
  usedFallback?: string;
  advisories?: string[];
  factCheckPassed?: boolean | null;
  unifiedEdited?: boolean;
  autoRouteDecision?: {
    tier: 'simple' | 'moderate' | 'complex';
    appliedMode: string;
    reason: string;
    savedCalls: number;
  };
  qualityStats?: {
    blockers: number;
    majors: number;
    minors: number;
    exaggerationsCaught: number;
    consistencyPassed: boolean | null;
    consistencyRepaired?: boolean;
  };
  relayTurns?: number;
  selectedDualMode?: {
    mode: DecisionMode;
    source: 'prompt_auto' | 'manual';
    reason: string;
  };
  needsUserInput?: {
    question: string;
  };
  interjectionsApplied?: number;
}

export interface RunRecord {
  runId: string;
  timestamp: number;
  taskPreview: string;
  topology: string;
  decisionMode: DecisionMode | 'single';
  approved: boolean | null;
  consensusStatus?: ConsensusStatus;
  proposalId?: string;
  roundsUsed?: number;
  maxRounds?: number;
  totalDurationMs: number;
  deliverables: DeliverableItem[];
}

export function getModelSpec(modelId: string, fallbackProvider: ProviderId = 'gpt'): ModelSpec {
  if (MODEL_CATALOG[modelId]) {
    return MODEL_CATALOG[modelId];
  }
  return fallbackProvider === 'gpt'
    ? MODEL_CATALOG['gpt-6.3-astra']
    : MODEL_CATALOG['Gemini 4 Neon'];
}

export function normalizeEffort(modelId: string, effort: string | undefined, provider: ProviderId): string {
  const spec = getModelSpec(modelId, provider);
  if (effort && spec.efforts.includes(effort)) {
    return effort;
  }
  return spec.defaultEffort;
}

export function normalizeSlot(
  raw: Partial<SlotConfig> | undefined,
  provider: ProviderId,
  defaults: SlotConfig,
  allowedModelIds?: string[],
): SlotConfig {
  const candidateModel = typeof raw?.model === 'string' ? raw.model : defaults.model;
  const spec = MODEL_CATALOG[candidateModel];
  const isAllowed = !allowedModelIds || allowedModelIds.includes(candidateModel);
  const model = spec && spec.provider === provider && isAllowed ? spec.id : defaults.model;
  const effort = normalizeEffort(model, raw?.effort ?? defaults.effort, provider);
  const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : defaults.enabled;
  return { enabled, model, effort };
}

const VALID_PRESETS: PermissionPreset[] = [
  'read-only',
  'workspace-write',
  'auto-sandbox',
  'full-access',
];

const VALID_GPT_PERMS: GptPermissionMode[] = [
  'read-only',
  'workspace-write',
  'approve-for-me',
  'danger-full-access',
];

const VALID_GEMINI_PERMS: GeminiPermissionMode[] = [
  'plan-sandbox',
  'accept-edits-sandbox',
  'auto-sandbox',
  'skip-permissions',
];

export function normalizePermissions(raw?: Partial<PermissionConfig> | null): PermissionConfig {
  const preset: PermissionPreset =
    raw?.preset && VALID_PRESETS.includes(raw.preset) ? raw.preset : DEFAULT_PERMISSIONS.preset;
  const customOverride = Boolean(raw?.customOverride);
  const gptSandbox: GptPermissionMode =
    raw?.gptSandbox && VALID_GPT_PERMS.includes(raw.gptSandbox)
      ? raw.gptSandbox
      : PRESET_PROVIDER_MAP[preset].gptSandbox;
  const geminiMode: GeminiPermissionMode =
    raw?.geminiMode && VALID_GEMINI_PERMS.includes(raw.geminiMode)
      ? raw.geminiMode
      : PRESET_PROVIDER_MAP[preset].geminiMode;
  const workingDir = typeof raw?.workingDir === 'string' ? raw.workingDir.trim() : '';

  return {
    preset,
    customOverride,
    gptSandbox,
    geminiMode,
    workingDir,
  };
}

export function normalizeModelSlot(
  raw: Partial<ModelSlot> | undefined | null,
  fallback: ModelSlot,
  role: 'decision' | 'execution',
): ModelSlot {
  const allowed = role === 'decision' ? ALL_DECISION_MODEL_IDS : ALL_EXECUTION_MODEL_IDS;
  const candidateModel = typeof raw?.model === 'string' ? raw.model.trim() : '';
  const spec = candidateModel ? MODEL_CATALOG[candidateModel] : undefined;
  if (spec && allowed.includes(spec.id)) {
    return {
      provider: spec.provider,
      model: spec.id,
      effort: normalizeEffort(spec.id, raw?.effort ?? fallback.effort, spec.provider),
    };
  }
  const fallbackSpec = MODEL_CATALOG[fallback.model] ?? getModelSpec(fallback.model, fallback.provider);
  return {
    provider: fallbackSpec.provider,
    model: fallbackSpec.id,
    effort: normalizeEffort(fallbackSpec.id, raw?.effort ?? fallback.effort, fallbackSpec.provider),
  };
}

export function normalizeConfig(input?: Partial<OrchestratorConfig> | null): OrchestratorConfig {
  const raw = input ?? {};

  const orchestratorTopology: OrchestratorTopology =
    raw.orchestratorTopology === 'single' ? 'single' : 'dual';

  const dualSelectionMode: DualSelectionMode =
    raw.dualSelectionMode === 'collaborate' ||
    raw.dualSelectionMode === 'compare' ||
    raw.dualSelectionMode === 'supervise'
      ? raw.dualSelectionMode
      : 'auto';

  const singleOrchestrator: RelayPairConfig = {
    planner: normalizeModelSlot(
      raw.singleOrchestrator?.planner,
      DEFAULT_CONFIG.singleOrchestrator.planner,
      'decision',
    ),
    executor: normalizeModelSlot(
      raw.singleOrchestrator?.executor,
      DEFAULT_CONFIG.singleOrchestrator.executor,
      'execution',
    ),
  };

  const dualOrchestrator: DualOrchestratorConfig = {
    collaborate: {
      decisionA: normalizeModelSlot(
        raw.dualOrchestrator?.collaborate?.decisionA,
        DEFAULT_CONFIG.dualOrchestrator.collaborate.decisionA,
        'decision',
      ),
      decisionB: normalizeModelSlot(
        raw.dualOrchestrator?.collaborate?.decisionB,
        DEFAULT_CONFIG.dualOrchestrator.collaborate.decisionB,
        'decision',
      ),
      executor: normalizeModelSlot(
        raw.dualOrchestrator?.collaborate?.executor,
        DEFAULT_CONFIG.dualOrchestrator.collaborate.executor,
        'execution',
      ),
    },
    compare: {
      branchA: {
        planner: normalizeModelSlot(
          raw.dualOrchestrator?.compare?.branchA?.planner,
          DEFAULT_CONFIG.dualOrchestrator.compare.branchA.planner,
          'decision',
        ),
        executor: normalizeModelSlot(
          raw.dualOrchestrator?.compare?.branchA?.executor,
          DEFAULT_CONFIG.dualOrchestrator.compare.branchA.executor,
          'execution',
        ),
      },
      branchB: {
        planner: normalizeModelSlot(
          raw.dualOrchestrator?.compare?.branchB?.planner,
          DEFAULT_CONFIG.dualOrchestrator.compare.branchB.planner,
          'decision',
        ),
        executor: normalizeModelSlot(
          raw.dualOrchestrator?.compare?.branchB?.executor,
          DEFAULT_CONFIG.dualOrchestrator.compare.branchB.executor,
          'execution',
        ),
      },
    },
    supervise: {
      supervisor: normalizeModelSlot(
        raw.dualOrchestrator?.supervise?.supervisor,
        DEFAULT_CONFIG.dualOrchestrator.supervise.supervisor,
        'decision',
      ),
      planner: normalizeModelSlot(
        raw.dualOrchestrator?.supervise?.planner,
        DEFAULT_CONFIG.dualOrchestrator.supervise.planner,
        'decision',
      ),
      executor: normalizeModelSlot(
        raw.dualOrchestrator?.supervise?.executor,
        DEFAULT_CONFIG.dualOrchestrator.supervise.executor,
        'execution',
      ),
    },
  };

  const normalProvider: ProviderId = raw.normal?.provider === 'gemini' ? 'gemini' : 'gpt';
  const rawNormalModel =
    raw.normal?.model ?? (normalProvider === 'gpt' ? 'gpt-6.3-astra' : 'Gemini 4 Neon');
  const normalSpec = MODEL_CATALOG[rawNormalModel];
  const normalModel =
    normalSpec &&
    normalSpec.provider === normalProvider &&
    NORMAL_MODELS_BY_PROVIDER[normalProvider].includes(normalSpec.id)
      ? normalSpec.id
      : normalProvider === 'gpt'
        ? 'gpt-6.3-astra'
        : 'Gemini 4 Neon';
  const normalEffort = normalizeEffort(normalModel, raw.normal?.effort, normalProvider);

  const decisionOrder: DecisionOrder =
    Array.isArray(raw.decisionOrder) &&
    raw.decisionOrder[0] === 'gemini' &&
    raw.decisionOrder[1] === 'gpt'
      ? ['gemini', 'gpt']
      : ['gpt', 'gemini'];

  const decisionModels: Record<ProviderId, SlotConfig> = {
    gpt: normalizeSlot(
      raw.decisionModels?.gpt,
      'gpt',
      DEFAULT_CONFIG.decisionModels.gpt,
      DECISION_MODELS_BY_PROVIDER.gpt,
    ),
    gemini: normalizeSlot(
      raw.decisionModels?.gemini,
      'gemini',
      DEFAULT_CONFIG.decisionModels.gemini,
      DECISION_MODELS_BY_PROVIDER.gemini,
    ),
  };

  const executionModels: Record<ProviderId, SlotConfig> = {
    gpt: normalizeSlot(
      raw.executionModels?.gpt,
      'gpt',
      DEFAULT_CONFIG.executionModels.gpt,
      EXECUTION_MODELS_BY_PROVIDER.gpt,
    ),
    gemini: normalizeSlot(
      raw.executionModels?.gemini,
      'gemini',
      DEFAULT_CONFIG.executionModels.gemini,
      EXECUTION_MODELS_BY_PROVIDER.gemini,
    ),
  };

  const active = typeof raw.active === 'boolean' ? raw.active : DEFAULT_CONFIG.active;

  const orchestratorEnabled =
    typeof raw.orchestratorEnabled === 'boolean'
      ? raw.orchestratorEnabled
      : DEFAULT_CONFIG.orchestratorEnabled;

  if (orchestratorEnabled && !decisionModels.gpt.enabled && !decisionModels.gemini.enabled) {
    decisionModels[decisionOrder[0]].enabled = true;
  }

  const decisionMode: DecisionMode =
    raw.decisionMode === 'compare' || raw.decisionMode === 'supervise'
      ? raw.decisionMode
      : 'collaborate';

  const rawRounds =
    typeof raw.maxRounds === 'number' && Number.isFinite(raw.maxRounds)
      ? Math.round(raw.maxRounds)
      : DEFAULT_CONFIG.maxRounds;
  const hasAnyExecutor = executionModels.gpt.enabled || executionModels.gemini.enabled;
  const minAllowedRounds =
    orchestratorEnabled && decisionMode === 'supervise' && hasAnyExecutor
      ? MIN_SUPERVISE_EXEC_ROUNDS
      : MIN_REVIEW_ROUNDS;
  const maxRounds = Math.min(MAX_REVIEW_ROUNDS, Math.max(minAllowedRounds, rawRounds));

  const lockOrchestration =
    typeof raw.lockOrchestration === 'boolean'
      ? raw.lockOrchestration
      : DEFAULT_CONFIG.lockOrchestration;

  const executionStrategy: ExecutionStrategy =
    raw.executionStrategy === 'compare' ? 'compare' : 'split';

  const permissions = normalizePermissions(raw.permissions);
  const saveHistory = raw.saveHistory === true;

  const modelAliases: Record<string, string> = {};
  if (raw.modelAliases && typeof raw.modelAliases === 'object') {
    for (const [k, v] of Object.entries(raw.modelAliases)) {
      if (typeof k === 'string' && typeof v === 'string' && v.trim().length > 0) {
        modelAliases[k] = v.trim();
      }
    }
  }

  return {
    active,
    orchestratorEnabled,
    orchestratorTopology,
    dualSelectionMode,
    lockOrchestration,
    saveHistory,
    normal: {
      provider: normalProvider,
      model: normalModel,
      effort: normalEffort,
    },
    singleOrchestrator,
    dualOrchestrator,
    decisionOrder,
    decisionModels,
    decisionMode,
    maxRounds,
    executionModels,
    executionStrategy,
    permissions,
    modelAliases,
  };
}

export const GPT_PERM_RANK: Record<GptPermissionMode, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'approve-for-me': 2,
  'danger-full-access': 3,
};

export const GEMINI_PERM_RANK: Record<GeminiPermissionMode, number> = {
  'plan-sandbox': 0,
  'accept-edits-sandbox': 1,
  'auto-sandbox': 2,
  'skip-permissions': 3,
};

export function isWritablePermission(perms: PermissionConfig): boolean {
  const eff = resolveEffectivePermissions(perms);
  return eff.gptSandbox !== 'read-only' || eff.geminiMode !== 'plan-sandbox';
}

export function withReadOnlyPermissions(config: OrchestratorConfig): OrchestratorConfig {
  return {
    ...config,
    permissions: {
      ...config.permissions,
      preset: 'read-only',
      customOverride: false,
      gptSandbox: 'read-only',
      geminiMode: 'plan-sandbox',
    },
  };
}

/**
 * Clamp `candidate` so it can never exceed the user-saved `ceiling`
 * for GPT sandbox, Gemini approval mode, or workingDir scope.
 */
export function enforcePermissionCeiling(
  candidate: PermissionConfig,
  ceiling: PermissionConfig,
): PermissionConfig {
  const effCand = resolveEffectivePermissions(candidate);
  const effCeil = resolveEffectivePermissions(ceiling);

  const gptSandbox =
    GPT_PERM_RANK[effCand.gptSandbox] <= GPT_PERM_RANK[effCeil.gptSandbox]
      ? effCand.gptSandbox
      : effCeil.gptSandbox;
  const geminiMode =
    GEMINI_PERM_RANK[effCand.geminiMode] <= GEMINI_PERM_RANK[effCeil.geminiMode]
      ? effCand.geminiMode
      : effCeil.geminiMode;

  const sameAsCeiling =
    gptSandbox === effCeil.gptSandbox && geminiMode === effCeil.geminiMode;

  // Never allow caller override to escape the saved workingDir ceiling
  const workingDir = effCeil.workingDir ? effCeil.workingDir : '';

  return {
    preset: sameAsCeiling
      ? ceiling.preset
      : gptSandbox === 'read-only' && geminiMode === 'plan-sandbox'
        ? 'read-only'
        : candidate.preset,
    customOverride:
      sameAsCeiling
        ? ceiling.customOverride
        : !(gptSandbox === 'read-only' && geminiMode === 'plan-sandbox'),
    gptSandbox,
    geminiMode,
    workingDir,
  };
}

export function sanitizePathText(text: string): string {
  return text
    .replace(/[A-Za-z]:\\Users\\[^\\\s'"`<>|]+/g, '<USER_HOME>')
    .replace(/[A-Za-z]:\/Users\/[^/\s'"`<>|]+/g, '<USER_HOME>')
    .replace(/\/(?:Users|home)\/[^/\s'"`<>|]+/g, '<USER_HOME>');
}

export interface ModelSafePermissions {
  preset: PermissionPreset;
  customOverride: boolean;
  gptSandbox: GptPermissionMode;
  geminiMode: GeminiPermissionMode;
  hasWorkingDir: boolean;
}

export interface ModelSafeConfig extends Omit<OrchestratorConfig, 'permissions'> {
  permissions: ModelSafePermissions;
}

export function sanitizeConfigForModel(config: OrchestratorConfig): ModelSafeConfig {
  return {
    active: config.active,
    orchestratorEnabled: config.orchestratorEnabled,
    orchestratorTopology: config.orchestratorTopology,
    dualSelectionMode: config.dualSelectionMode,
    lockOrchestration: config.lockOrchestration,
    saveHistory: config.saveHistory,
    normal: config.normal,
    singleOrchestrator: config.singleOrchestrator,
    dualOrchestrator: config.dualOrchestrator,
    decisionOrder: config.decisionOrder,
    decisionModels: config.decisionModels,
    decisionMode: config.decisionMode,
    maxRounds: config.maxRounds,
    executionModels: config.executionModels,
    executionStrategy: config.executionStrategy,
    permissions: {
      preset: config.permissions.preset,
      customOverride: config.permissions.customOverride,
      gptSandbox: config.permissions.gptSandbox,
      geminiMode: config.permissions.geminiMode,
      hasWorkingDir: Boolean(config.permissions.workingDir),
    },
    modelAliases: config.modelAliases,
  };
}

export function sanitizeEnvForModel(env: EnvStatus): Record<string, unknown> {
  return {
    codex: {
      installed: env.codex.installed,
      version: env.codex.version,
      installHint: env.codex.installHint,
    },
    agy: {
      installed: env.agy.installed,
      version: env.agy.version,
      installHint: env.agy.installHint,
    },
    checkedAt: env.checkedAt,
  };
}

export function sanitizeQuotasForModel(quotas: DualQuotaSnapshot): DualQuotaSnapshot {
  return {
    fetchedAt: quotas.fetchedAt,
    gpt: {
      ...quotas.gpt,
      message: quotas.gpt.message ? sanitizePathText(quotas.gpt.message) : undefined,
    },
    gemini: {
      ...quotas.gemini,
      message: quotas.gemini.message ? sanitizePathText(quotas.gemini.message) : undefined,
    },
  };
}

export function getActiveDecisionSlots(config: OrchestratorConfig): Array<{
  provider: ProviderId;
  slot: SlotConfig;
}> {
  return config.decisionOrder
    .map((provider) => ({ provider, slot: config.decisionModels[provider] }))
    .filter((entry) => entry.slot.enabled);
}

export function getActiveExecutionSlots(config: OrchestratorConfig): Array<{
  provider: ProviderId;
  slot: SlotConfig;
}> {
  const order: ProviderId[] = ['gpt', 'gemini'];
  return order
    .map((provider) => ({ provider, slot: config.executionModels[provider] }))
    .filter((entry) => entry.slot.enabled);
}

const MODE_LABELS: Record<DecisionMode, string> = {
  collaborate: 'Collaborate',
  compare: 'Compare',
  supervise: 'Supervise',
};

export function getTopologyTag(config: OrchestratorConfig): string {
  if (!config.active) {
    return 'Off';
  }
  if (!config.orchestratorEnabled) {
    const spec = getModelSpec(config.normal.model, config.normal.provider);
    return `${spec.label} · ${config.normal.effort}`;
  }
  if (config.orchestratorTopology === 'single') {
    return 'Single · 1→1';
  }
  if (config.dualSelectionMode === 'auto') {
    return 'Dual · Auto';
  }
  const topologyByMode: Record<DecisionMode, string> = {
    collaborate: 'Dual · Collaborate (2→1)',
    compare: 'Dual · Compare (1→1×2)',
    supervise: 'Dual · Supervise (A 👁 B→b)',
  };
  return topologyByMode[config.dualSelectionMode];
}

export function summarizePermissions(
  perms: PermissionConfig,
  opts?: { includeWorkingDir?: boolean },
): string {
  const dirSuffix = perms.workingDir
    ? opts?.includeWorkingDir
      ? ` (${perms.workingDir})`
      : ' (custom workspace)'
    : '';
  if (perms.customOverride) {
    return `Perm: GPT=${perms.gptSandbox} / Gemini=${perms.geminiMode}${dirSuffix}`;
  }
  return `Perm: ${PERMISSION_LABELS[perms.preset]}${dirSuffix}`;
}

function fmtSlot(s: ModelSlot): string {
  return `${getModelSpec(s.model, s.provider).label}(${s.effort})`;
}

export function summarizeConfig(
  config: OrchestratorConfig,
  opts?: { includeWorkingDir?: boolean },
): string {
  if (!config.active) {
    return 'BiMo: Off (native mode)';
  }
  const permDesc = summarizePermissions(config.permissions, opts);
  if (!config.orchestratorEnabled) {
    const spec = getModelSpec(config.normal.model, config.normal.provider);
    return `Single Model: ${spec.label} (${config.normal.effort}) | ${permDesc}`;
  }

  if (config.orchestratorTopology === 'single') {
    const s = config.singleOrchestrator;
    return `[Single · 1→1] Planner: ${fmtSlot(s.planner)} ↔ Exec: ${fmtSlot(s.executor)} | ${permDesc}`;
  }

  const d = config.dualOrchestrator;
  const routeLabel =
    config.dualSelectionMode === 'auto'
      ? 'Auto (prompt-routed)'
      : MODE_LABELS[config.dualSelectionMode];
  const col = `Collab: ${fmtSlot(d.collaborate.decisionA)} + ${fmtSlot(d.collaborate.decisionB)} → ${fmtSlot(d.collaborate.executor)}`;
  const cmp = `Compare: (${fmtSlot(d.compare.branchA.planner)}→${fmtSlot(d.compare.branchA.executor)}) vs (${fmtSlot(d.compare.branchB.planner)}→${fmtSlot(d.compare.branchB.executor)})`;
  const sup = `Supervise: ${fmtSlot(d.supervise.supervisor)} 👁 (${fmtSlot(d.supervise.planner)}→${fmtSlot(d.supervise.executor)})`;
  return `[${getTopologyTag(config)}] Route: ${routeLabel} | ${col} | ${cmp} | ${sup} | ${permDesc}`;
}
