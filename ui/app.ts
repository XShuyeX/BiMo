import { createControls } from './controls.js';
import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type ProviderId = 'gpt' | 'gemini';
type DecisionMode = 'collaborate' | 'compare' | 'supervise';
type OrchestratorTopology = 'single' | 'dual';
type DualSelectionMode = 'auto' | DecisionMode;
type ExecutionStrategy = 'split' | 'compare';
type PermissionPreset = 'read-only' | 'workspace-write' | 'auto-sandbox' | 'full-access';
type GptPermissionMode = 'read-only' | 'workspace-write' | 'approve-for-me' | 'danger-full-access';
type GeminiPermissionMode =
  | 'plan-sandbox'
  | 'accept-edits-sandbox'
  | 'auto-sandbox'
  | 'skip-permissions';

interface ModelSpec {
  id: string;
  label: string;
  provider: ProviderId;
  efforts: string[];
  defaultEffort: string;
}

const MODELS: Record<string, ModelSpec> = {
  'gpt-6.3-astra': {
    id: 'gpt-6.3-astra',
    label: 'GPT-6.3 Astra',
    provider: 'gpt',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
    defaultEffort: 'medium',
  },
  'gpt-6.2-sol': {
    id: 'gpt-6.2-sol',
    label: 'GPT-6.2 Sol',
    provider: 'gpt',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    defaultEffort: 'medium',
  },
  'gpt-6.1-terra': {
    id: 'gpt-6.1-terra',
    label: 'GPT-6.1 Terra',
    provider: 'gpt',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    defaultEffort: 'low',
  },
  'gpt-6-luna': {
    id: 'gpt-6-luna',
    label: 'GPT-6 Luna',
    provider: 'gpt',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
  },
  'Gemini 4 Neon': {
    id: 'Gemini 4 Neon',
    label: 'Gemini 4 Neon',
    provider: 'gemini',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'high',
  },
  'Gemini 4 Carbon': {
    id: 'Gemini 4 Carbon',
    label: 'Gemini 4 Carbon',
    provider: 'gemini',
    efforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
  },
  'Gemini 4 Hydrogen': {
    id: 'Gemini 4 Hydrogen',
    label: 'Gemini 4 Hydrogen',
    provider: 'gemini',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'medium',
  },
};

const ALL_DECISION_IDS: string[] = ['gpt-6.3-astra', 'gpt-6.2-sol', 'Gemini 4 Neon', 'Gemini 4 Carbon'];
const ALL_EXECUTION_IDS: string[] = [
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6-luna',
  'Gemini 4 Neon',
  'Gemini 4 Carbon',
  'Gemini 4 Hydrogen',
];

const PRESET_LABEL: Record<PermissionPreset, string> = {
  'read-only': 'Read-only',
  'workspace-write': 'Workspace',
  'auto-sandbox': 'Auto',
  'full-access': 'Full',
};

interface ModelSlot {
  provider: ProviderId;
  model: string;
  effort: string;
}

interface RelayPairConfig {
  planner: ModelSlot;
  executor: ModelSlot;
}

interface DualOrchestratorConfig {
  collaborate: { decisionA: ModelSlot; decisionB: ModelSlot; executor: ModelSlot };
  compare: { branchA: RelayPairConfig; branchB: RelayPairConfig };
  supervise: { supervisor: ModelSlot; planner: ModelSlot; executor: ModelSlot };
}

interface SlotConfig {
  enabled: boolean;
  model: string;
  effort: string;
}

interface PermissionConfig {
  preset: PermissionPreset;
  customOverride: boolean;
  gptSandbox: GptPermissionMode;
  geminiMode: GeminiPermissionMode;
  workingDir: string;
}

interface OrchestratorConfig {
  active: boolean;
  orchestratorEnabled: boolean;
  orchestratorTopology: OrchestratorTopology;
  dualSelectionMode: DualSelectionMode;
  lockOrchestration: boolean;
  saveHistory: boolean;
  normal: { provider: ProviderId; model: string; effort: string };
  singleOrchestrator: RelayPairConfig;
  dualOrchestrator: DualOrchestratorConfig;
  decisionOrder: ['gpt', 'gemini'] | ['gemini', 'gpt'];
  decisionModels: Record<ProviderId, SlotConfig>;
  decisionMode: DecisionMode;
  maxRounds: number;
  executionModels: Record<ProviderId, SlotConfig>;
  executionStrategy: ExecutionStrategy;
  permissions: PermissionConfig;
  modelAliases: Record<string, string>;
}

interface QuotaWindow {
  usedPercent: number;
  remainingPercent: number;
  windowMins: number;
  resetsAt: number | null;
}

interface ProviderQuota {
  provider: ProviderId;
  status: 'ok' | 'not_installed' | 'unauthenticated' | 'error';
  planType: string | null;
  fiveHour: QuotaWindow | null;
  weekly: QuotaWindow | null;
  message?: string;
}

interface DualQuotaSnapshot {
  gpt: ProviderQuota;
  gemini: ProviderQuota;
  fetchedAt: number;
}

interface DeliverableItem {
  id: string;
  title: string;
  providerLabel: string;
  model: string;
  effort: string;
  content: string;
}

interface RunRecord {
  runId: string;
  timestamp: number;
  taskPreview: string;
  topology: string;
  decisionMode: string;
  approved: boolean | null;
  consensusStatus?: string;
  roundsUsed?: number;
  maxRounds?: number;
  totalDurationMs: number;
  deliverables: DeliverableItem[];
}

interface PanelState {
  config: OrchestratorConfig;
  configSanitized?: boolean;
  summary: string;
  quotas: DualQuotaSnapshot | null;
  recentRuns: RunRecord[];
  historyCount?: number;
  historyWarning?: string;
  hasLegacyHistory?: boolean;
  workspaceScopeHash?: string;
  cleared?: boolean;
  clearedCurrent?: boolean;
  clearedLegacy?: boolean;
  legacyCleared?: boolean;
  latestResult?: {
    warnings?: string[];
    topology: string;
    decisionMode: string;
    consensusStatus?: string;
    roundsUsed?: number;
    maxRounds?: number;
    approved: boolean | null;
    reviewerComment?: string;
    deliverables: DeliverableItem[];
    totalDurationMs: number;
  };
}

let state: PanelState = {
  config: {
    active: true,
    orchestratorEnabled: false,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'auto',
    lockOrchestration: true,
    saveHistory: false,
    normal: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'medium' },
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
      gpt: { enabled: true, model: 'gpt-6.3-astra', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Neon', effort: 'high' },
    },
    decisionMode: 'collaborate',
    maxRounds: 2,
    executionModels: {
      gpt: { enabled: false, model: 'gpt-6.2-sol', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
    executionStrategy: 'split',
    permissions: {
      preset: 'read-only',
      customOverride: false,
      gptSandbox: 'read-only',
      geminiMode: 'plan-sandbox',
      workingDir: '',
    },
    modelAliases: {},
  },
  summary: 'Loading...',
  quotas: null,
  recentRuns: [],
  historyCount: 0,
};

let syncing = false;
let refreshingQuotas = false;
let loadingHistory = false;
let clearingHistory = false;
let runningTest = false;
let statusMessage = 'Ready';
let testPromptDraft = '';
let openMenuId: string | null = null;
let historyOpen = false;
let runnerOpen = false;
let hasNativeComposer = true;
let lastWorkspaceScopeHash = '';

interface OpenAISkybridge {
  toolOutput?: unknown;
  theme?: 'light' | 'dark';
  callTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  subscribe?: (cb: (s: { toolOutput?: unknown; theme?: 'light' | 'dark' }) => void) => () => void;
}

function getSkybridge(): OpenAISkybridge | undefined {
  return (window as unknown as { openai?: OpenAISkybridge }).openai;
}

let bridgeMode: 'mcp-app' | 'skybridge' = 'mcp-app';

const app = new App({ name: 'bimo', version: '2.0.5' });

async function callHostTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (bridgeMode === 'skybridge') {
    const sb = getSkybridge();
    if (sb?.callTool) {
      return sb.callTool(name, args);
    }
  }
  return app.callServerTool({ name, arguments: args });
}

function esc(str: unknown): string {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const ICONS = {
  chevron:
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  check:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  orchestrator:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="12" cy="18" r="3"/><path d="M8 8.5 10.8 15.3"/><path d="M16 8.5 13.2 15.3"/></svg>',
  shield:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/></svg>',
  refresh:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
  history:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  terminal:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 17 6-6-6-6"/><path d="M12 19h8"/></svg>',
  swap:
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/></svg>',
  collab:
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="12" r="5"/><circle cx="15" cy="12" r="5"/></svg>',
  compare:
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="7" height="16" rx="1.5"/><rect x="14" y="4" width="7" height="16" rx="1.5"/></svg>',
  supervise:
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z"/><circle cx="12" cy="12" r="2.5"/></svg>',
  arrowUp:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 7-7 7 7"/><path d="M12 19V5"/></svg>',
};

function formatReset(resetsAt: number | null): string {
  if (!resetsAt) return '';
  const diffSec = Math.max(0, resetsAt - Math.floor(Date.now() / 1000));
  if (diffSec < 60) return '<1m';
  const mins = Math.floor(diffSec / 60);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days >= 1) return `${days}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${mins % 60}m`;
  return `${mins}m`;
}

function renderQuotaMetric(label: string, win: QuotaWindow | null): string {
  if (!win) {
    return `
      <div class="q-metric">
        <span class="q-label">${esc(label)}</span>
        <div class="q-track"><div class="q-fill" style="width:0%"></div></div>
        <span class="q-pct">--</span>
      </div>
    `;
  }
  const reset = formatReset(win.resetsAt);
  const tip = reset ? `${label}: ${win.remainingPercent}% left (resets in ${reset})` : `${label}: ${win.remainingPercent}% left`;
  return `
    <div class="q-metric" title="${esc(tip)}">
      <span class="q-label">${esc(label)}</span>
      <div class="q-track"><div class="q-fill" style="width:${win.remainingPercent}%"></div></div>
      <span class="q-pct">${win.remainingPercent}%</span>
    </div>
  `;
}

function renderQuotaStrip(): string {
  const renderOne = (label: string, q: ProviderQuota | undefined) => {
    if (!q) {
      return `<div class="quota-item"><span class="quota-provider">${esc(label)}</span><span class="quota-err">--</span></div>`;
    }
    if (q.status !== 'ok') {
      const msg =
        q.status === 'not_installed'
          ? 'CLI missing'
          : q.status === 'unauthenticated'
            ? 'Sign in'
            : 'Unavailable';
      return `<div class="quota-item" title="${esc(q.message || msg)}"><span class="quota-provider">${esc(label)}</span><span class="quota-err">${esc(msg)}</span></div>`;
    }
    const planTip = q.planType ? `${label} (${q.planType})` : label;
    return `
      <div class="quota-item" title="${esc(planTip)}">
        <span class="quota-provider">${esc(label)}</span>
        <div class="quota-bars">
          ${renderQuotaMetric('5h', q.fiveHour)}
          ${renderQuotaMetric('7d', q.weekly)}
        </div>
      </div>
    `;
  };

  return `
    <div class="quota-strip">
      ${renderOne('GPT', state.quotas?.gpt)}
      ${renderOne('Gemini', state.quotas?.gemini)}
    </div>
  `;
}

function renderEffortSlider(
  target: string,
  modelId: string,
  currentEffort: string,
  disabled = false,
): string {
  const spec = MODELS[modelId];
  const efforts = spec ? spec.efforts : ['low', 'medium', 'high'];
  const idx = Math.max(0, efforts.indexOf(currentEffort));
  const maxIdx = Math.max(1, efforts.length - 1);
  const pct = efforts.length <= 1 ? 100 : Math.round((idx / maxIdx) * 100);

  return `
    <div class="slider-wrap" data-slider-group="${esc(target)}">
      <input
        type="range"
        class="effort-slider"
        min="0"
        max="${maxIdx}"
        step="1"
        value="${idx}"
        style="--fill-pct:${pct}%"
        data-action="slide-effort"
        data-target="${esc(target)}"
        data-model="${esc(modelId)}"
        ${disabled ? 'disabled' : ''}
      />
      <div class="slider-ticks">
        ${efforts
          .map(
            (eff, i) => `
            <button
              type="button"
              class="tick-btn ${i === idx ? 'is-active' : ''}"
              data-action="set-effort"
              data-target="${esc(target)}"
              data-effort="${esc(eff)}"
              ${disabled ? 'disabled' : ''}
            >${esc(eff)}</button>
          `,
          )
          .join('')}
      </div>
    </div>
  `;
}

function renderModelDropdown(
  menuId: string,
  currentModelId: string,
  groups: Array<{ title: string; provider: ProviderId; modelIds: string[] }>,
  targetAction: string,
  extraAttrs = '',
  disabled = false,
): string {
  const label = MODELS[currentModelId]?.label ?? currentModelId;
  const isOpen = openMenuId === menuId;

  return `
    <div class="dropdown-anchor" data-menu-root="${esc(menuId)}">
      <button
        type="button"
        class="dropdown-trigger"
        data-action="toggle-menu"
        data-menu-id="${esc(menuId)}"
        ${disabled ? 'disabled' : ''}
      >
        <span>${esc(label)}</span>
        ${ICONS.chevron}
      </button>
      ${
        isOpen
          ? `
        <div class="dropdown-menu">
          ${groups
            .map(
              (g) => `
              ${groups.length > 1 ? `<div class="dropdown-section">${esc(g.title)}</div>` : ''}
              ${g.modelIds
                .map((id) => {
                  const m = MODELS[id];
                  if (!m) return '';
                  const selected = m.id === currentModelId;
                  return `
                    <button
                      type="button"
                      class="dropdown-item ${selected ? 'is-selected' : ''}"
                      data-action="${esc(targetAction)}"
                      data-provider="${m.provider}"
                      data-model="${esc(m.id)}"
                      ${extraAttrs}
                    >
                      <span>${esc(m.label)}</span>
                      <span>${selected ? ICONS.check : ''}</span>
                    </button>
                  `;
                })
                .join('')}
            `,
            )
            .join('')}
        </div>
      `
          : ''
      }
    </div>
  `;
}

function renderPermissionsMenu(cfg: OrchestratorConfig): string {
  const p = cfg.permissions;
  const shortLabel = p.customOverride ? 'Custom' : PRESET_LABEL[p.preset];
  const isOpen = openMenuId === 'permissions';

  return `
    <div class="dropdown-anchor" data-menu-root="permissions">
      <button
        type="button"
        class="icon-btn ${isOpen ? 'is-active' : ''}"
        data-action="toggle-menu"
        data-menu-id="permissions"
        title="Model permissions"
      >
        ${ICONS.shield}
        <span>${esc(shortLabel)}</span>
        ${ICONS.chevron}
      </button>
      ${
        isOpen
          ? `
        <div class="dropdown-menu align-right">
          <div class="dropdown-section">Permissions</div>
          ${(['read-only', 'workspace-write', 'auto-sandbox', 'full-access'] as PermissionPreset[])
            .map((preset) => {
              const selected = !p.customOverride && p.preset === preset;
              return `
                <button
                  type="button"
                  class="dropdown-item ${selected ? 'is-selected' : ''}"
                  data-action="set-perm-preset"
                  data-preset="${preset}"
                >
                  <span>${esc(PRESET_LABEL[preset])}</span>
                  <span>${selected ? ICONS.check : ''}</span>
                </button>
              `;
            })
            .join('')}
          <div class="dropdown-divider"></div>
          <div class="perm-form">
            <label class="perm-check" title="Prevent model tool overrides from changing mode, models, or review rounds">
              <input type="checkbox" data-action="toggle-lock-orchestration" ${cfg.lockOrchestration ? 'checked' : ''} />
              <span>Lock routing</span>
            </label>
            <label class="perm-check">
              <input type="checkbox" data-action="toggle-perm-custom" ${p.customOverride ? 'checked' : ''} />
              <span>Per-provider override</span>
            </label>
            <div class="perm-field">
              <span class="perm-label">GPT (codex)</span>
              <select class="select-mono" data-action="set-gpt-perm" ${p.customOverride ? '' : 'disabled'}>
                <option value="read-only" ${p.gptSandbox === 'read-only' ? 'selected' : ''}>read-only</option>
                <option value="workspace-write" ${p.gptSandbox === 'workspace-write' ? 'selected' : ''}>workspace-write</option>
                <option value="approve-for-me" ${p.gptSandbox === 'approve-for-me' ? 'selected' : ''}>approve-for-me</option>
                <option value="danger-full-access" ${p.gptSandbox === 'danger-full-access' ? 'selected' : ''}>danger-full-access</option>
              </select>
            </div>
            <div class="perm-field">
              <span class="perm-label">Gemini (agy)</span>
              <select class="select-mono" data-action="set-gemini-perm" ${p.customOverride ? '' : 'disabled'}>
                <option value="plan-sandbox" ${p.geminiMode === 'plan-sandbox' ? 'selected' : ''}>plan-sandbox</option>
                <option value="accept-edits-sandbox" ${p.geminiMode === 'accept-edits-sandbox' ? 'selected' : ''}>accept-edits-sandbox</option>
                <option value="auto-sandbox" ${p.geminiMode === 'auto-sandbox' ? 'selected' : ''}>auto-sandbox</option>
                <option value="skip-permissions" ${p.geminiMode === 'skip-permissions' ? 'selected' : ''}>skip-permissions</option>
              </select>
            </div>
            <div class="perm-field">
              <span class="perm-label">Working dir</span>
              <input
                id="perm-working-dir"
                type="text"
                class="input-mono"
                placeholder="Default cwd"
                value="${esc(p.workingDir)}"
                data-action="set-working-dir"
              />
            </div>
          </div>
        </div>
      `
          : ''
      }
    </div>
  `;
}

function renderNormalSurface(cfg: OrchestratorConfig): string {
  const providerLabel = cfg.normal.provider === 'gpt' ? 'GPT' : 'Gemini';
  const dropdown = renderModelDropdown(
    'normal-model',
    cfg.normal.model,
    [
      { title: 'GPT', provider: 'gpt', modelIds: ALL_EXECUTION_IDS.filter((id) => MODELS[id]?.provider === 'gpt') },
      { title: 'Gemini', provider: 'gemini', modelIds: ALL_EXECUTION_IDS.filter((id) => MODELS[id]?.provider === 'gemini') },
    ],
    'select-normal-model',
  );

  return `
    <div class="surface ${cfg.active ? '' : 'dimmed'}">
      <div class="bar-row">
        <div class="bar-left">
          ${dropdown}
          <span class="micro-tag">${esc(providerLabel)}</span>
        </div>
        <span class="effort-badge" data-effort-label="normal">${esc(cfg.normal.effort)}</span>
      </div>
      ${renderEffortSlider('normal', cfg.normal.model, cfg.normal.effort)}
    </div>
  `;
}

function getSlotByPath(cfg: OrchestratorConfig, slotPath: string): ModelSlot | null {
  if (slotPath === 'single.planner') return cfg.singleOrchestrator.planner;
  if (slotPath === 'single.executor') return cfg.singleOrchestrator.executor;
  if (slotPath === 'dual.collaborate.decisionA') return cfg.dualOrchestrator.collaborate.decisionA;
  if (slotPath === 'dual.collaborate.decisionB') return cfg.dualOrchestrator.collaborate.decisionB;
  if (slotPath === 'dual.collaborate.executor') return cfg.dualOrchestrator.collaborate.executor;
  if (slotPath === 'dual.compare.branchA.planner') return cfg.dualOrchestrator.compare.branchA.planner;
  if (slotPath === 'dual.compare.branchA.executor') return cfg.dualOrchestrator.compare.branchA.executor;
  if (slotPath === 'dual.compare.branchB.planner') return cfg.dualOrchestrator.compare.branchB.planner;
  if (slotPath === 'dual.compare.branchB.executor') return cfg.dualOrchestrator.compare.branchB.executor;
  if (slotPath === 'dual.supervise.supervisor') return cfg.dualOrchestrator.supervise.supervisor;
  if (slotPath === 'dual.supervise.planner') return cfg.dualOrchestrator.supervise.planner;
  if (slotPath === 'dual.supervise.executor') return cfg.dualOrchestrator.supervise.executor;
  return null;
}

function renderRelaySlot(
  slotPath: string,
  roleTag: string,
  roleType: 'decision' | 'execution',
  slot: ModelSlot,
): string {
  const allowedIds = roleType === 'decision' ? ALL_DECISION_IDS : ALL_EXECUTION_IDS;
  const groups: Array<{ title: string; provider: ProviderId; modelIds: string[] }> = [
    {
      title: 'GPT',
      provider: 'gpt',
      modelIds: allowedIds.filter((id) => MODELS[id]?.provider === 'gpt'),
    },
    {
      title: 'Gemini',
      provider: 'gemini',
      modelIds: allowedIds.filter((id) => MODELS[id]?.provider === 'gemini'),
    },
  ];
  const dropdown = renderModelDropdown(
    `slot-${slotPath}`,
    slot.model,
    groups,
    'select-relay-model',
    `data-slot-path="${esc(slotPath)}"`,
  );

  return `
    <div class="slot-box">
      <div class="bar-row">
        <div class="bar-left">
          <span class="micro-tag">${esc(roleTag)}</span>
          ${dropdown}
        </div>
        <span class="effort-badge" data-effort-label="${esc(slotPath)}">${esc(slot.effort)}</span>
      </div>
      ${renderEffortSlider(slotPath, slot.model, slot.effort)}
    </div>
  `;
}

function renderOrchestratorSurfaces(cfg: OrchestratorConfig): string {
  const dimmed = cfg.active ? '' : 'dimmed';
  const isSingle = cfg.orchestratorTopology === 'single';

  const headerBar = `
    <div class="surface ${dimmed}">
      <div class="section-top">
        <span class="section-label">Orchestrator Topology</span>
        <div class="seg-mono">
          <button type="button" class="seg-mono-btn ${isSingle ? 'is-active' : ''}" data-action="set-orch-topology" data-topology="single">Single (1→1)</button>
          <button type="button" class="seg-mono-btn ${!isSingle ? 'is-active' : ''}" data-action="set-orch-topology" data-topology="dual">Dual</button>
        </div>
      </div>
      ${
        isSingle
          ? `
        <div class="relay-pair-grid">
          <div class="dual-subhead">
            <span>Native Relay (unbounded Planner ↔ Executor handback)</span>
            <span class="micro-tag">Any model calls any model</span>
          </div>
          ${renderRelaySlot('single.planner', 'Planner', 'decision', cfg.singleOrchestrator.planner)}
          ${renderRelaySlot('single.executor', 'Executor', 'execution', cfg.singleOrchestrator.executor)}
        </div>
      `
          : `
        <div class="section-top" style="margin-top:4px;">
          <span class="section-label">Dual Route</span>
          <div class="seg-mono">
            <button type="button" class="seg-mono-btn ${cfg.dualSelectionMode === 'auto' ? 'is-active' : ''}" data-action="set-dual-selection" data-selection="auto" title="Pick Collaborate, Compare, or Supervise automatically from prompt">Auto</button>
            <button type="button" class="seg-mono-btn ${cfg.dualSelectionMode === 'collaborate' ? 'is-active' : ''}" data-action="set-dual-selection" data-selection="collaborate">${ICONS.collab}<span>Collaborate</span></button>
            <button type="button" class="seg-mono-btn ${cfg.dualSelectionMode === 'compare' ? 'is-active' : ''}" data-action="set-dual-selection" data-selection="compare">${ICONS.compare}<span>Compare</span></button>
            <button type="button" class="seg-mono-btn ${cfg.dualSelectionMode === 'supervise' ? 'is-active' : ''}" data-action="set-dual-selection" data-selection="supervise">${ICONS.supervise}<span>Supervise</span></button>
          </div>
        </div>
        <div class="slot-stack" style="margin-top:6px;">
          <div class="dual-mode-card ${cfg.dualSelectionMode === 'collaborate' ? 'is-focused' : ''}">
            <div class="dual-subhead">
              <span>${ICONS.collab} Collaborate (A + B ↔ C · no round limit)</span>
              <span class="micro-tag">2→1 Relay</span>
            </div>
            ${renderRelaySlot('dual.collaborate.decisionA', 'Decision A', 'decision', cfg.dualOrchestrator.collaborate.decisionA)}
            ${renderRelaySlot('dual.collaborate.decisionB', 'Decision B', 'decision', cfg.dualOrchestrator.collaborate.decisionB)}
            ${renderRelaySlot('dual.collaborate.executor', 'Executor C', 'execution', cfg.dualOrchestrator.collaborate.executor)}
          </div>

          <div class="dual-mode-card ${cfg.dualSelectionMode === 'compare' ? 'is-focused' : ''}">
            <div class="dual-subhead">
              <span>${ICONS.compare} Compare (A→a vs B→b · isolated · no round limit)</span>
              <span class="micro-tag">2 Outputs</span>
            </div>
            ${renderRelaySlot('dual.compare.branchA.planner', 'Branch A Plan', 'decision', cfg.dualOrchestrator.compare.branchA.planner)}
            ${renderRelaySlot('dual.compare.branchA.executor', 'Branch A Exec', 'execution', cfg.dualOrchestrator.compare.branchA.executor)}
            ${renderRelaySlot('dual.compare.branchB.planner', 'Branch B Plan', 'decision', cfg.dualOrchestrator.compare.branchB.planner)}
            ${renderRelaySlot('dual.compare.branchB.executor', 'Branch B Exec', 'execution', cfg.dualOrchestrator.compare.branchB.executor)}
          </div>

          <div class="dual-mode-card ${cfg.dualSelectionMode === 'supervise' ? 'is-focused' : ''}">
            <div class="dual-subhead">
              <span>${ICONS.supervise} Supervise (A audits B→b · no round limit)</span>
              <span class="micro-tag">1 Audited Output</span>
            </div>
            ${renderRelaySlot('dual.supervise.supervisor', 'Supervisor A', 'decision', cfg.dualOrchestrator.supervise.supervisor)}
            ${renderRelaySlot('dual.supervise.planner', 'Planner B', 'decision', cfg.dualOrchestrator.supervise.planner)}
            ${renderRelaySlot('dual.supervise.executor', 'Executor b', 'execution', cfg.dualOrchestrator.supervise.executor)}
          </div>
        </div>
      `
      }
    </div>
  `;

  return headerBar;
}

function renderRunnerAndHistory(): string {
  const showRunner = runnerOpen || !hasNativeComposer;
  const latest = state.latestResult ?? state.recentRuns[0];
  const deliverables = latest?.deliverables ?? [];

  const parts: string[] = [];

  if (showRunner) {
    parts.push(`
      <div class="composer-box">
        <textarea
          id="quick-task-input"
          class="composer-input"
          rows="1"
          placeholder="Ask BiMo..."
        >${esc(testPromptDraft)}</textarea>
        <button type="button" class="send-btn" data-action="run-quick-test" title="Run with BiMo" ${runningTest ? 'disabled' : ''}>
          ${ICONS.arrowUp}
        </button>
      </div>
    `);
  }

  if (historyOpen) {
    const cfg = state.config;
    const savedCount = state.historyCount ?? state.recentRuns.length;
    parts.push(`
      <div class="surface">
        <div class="section-top">
          <span class="section-label">Recent Runs${savedCount > 0 ? ` (${savedCount})` : ''}</span>
          ${latest?.consensusStatus ? `<span class="micro-tag">${esc(latest.consensusStatus)}</span>` : ''}
          ${typeof latest?.roundsUsed === 'number' && typeof latest?.maxRounds === 'number' ? `<span class="micro-tag">${latest.roundsUsed}/${latest.maxRounds}r</span>` : ''}
          ${latest?.approved === true ? '<span class="micro-tag">Approved</span>' : ''}
          ${latest?.approved === false ? '<span class="micro-tag">Not Passed</span>' : ''}
          <span style="margin-left:auto;display:inline-flex;align-items:center;gap:6px;">
            <button
              type="button"
              class="micro-tag ${cfg.saveHistory ? 'is-active' : ''}"
              data-action="toggle-save-history"
              title="Persist run outputs locally for this workspace (off by default)"
            >${cfg.saveHistory ? 'Save: On' : 'Save: Off'}</button>
            ${
              state.hasLegacyHistory
                ? `<button
              type="button"
              class="micro-tag"
              data-action="clear-legacy-history"
              title="Delete legacy pre-v1.2.0 ~/.bimo/history.jsonl file"
              ${clearingHistory ? 'disabled' : ''}
            >Clear legacy</button>`
                : ''
            }
            <button
              type="button"
              class="micro-tag"
              data-action="clear-history"
              title="Clear workspace history"
              ${clearingHistory || runningTest || loadingHistory ? 'disabled' : ''}
            >Clear</button>
          </span>
        </div>
        ${(state.latestResult?.warnings ?? []).map(w => '<div class="quota-err">' + esc(w) + '</div>').join('')}
        ${state.historyWarning ? '<div class="quota-err">' + esc(state.historyWarning) + '</div>' : ''}
        ${
          loadingHistory
            ? '<div class="quota-err">Loading history...</div>'
            : deliverables.length > 0
              ? `
          <div class="results-grid">
            ${deliverables
              .map(
                (d) => `
              <div class="result-box">
                <div class="result-head">
                  <span>${esc(d.title)}</span>
                  <span>${esc(d.effort)}</span>
                </div>
                <div class="result-body">${esc(d.content)}</div>
              </div>
            `,
              )
              .join('')}
          </div>
        `
              : `<div class="quota-err">${cfg.saveHistory ? 'No saved runs yet' : 'History saving is Off (privacy default)'}</div>`
        }
        ${
          state.recentRuns.length > 1
            ? `
          <div style="margin-top:6px;">
            ${state.recentRuns
              .slice(1, 5)
              .map(
                (r) => `
              <div class="history-row">
                <span>${esc(r.taskPreview)}</span>
                <span class="micro-tag">${esc(r.topology)}</span>
              </div>
            `,
              )
              .join('')}
          </div>
        `
            : ''
        }
      </div>
    `);
  }

  return parts.join('');
}

const controls = createControls(callHostTool, async () => {
  await refreshFullStateFromUi();
  await syncHostContext();
});

function render(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const cfg = state.config;

  root.innerHTML = `
    <div class="topbar">
      <div class="topbar-left">
        <span class="wordmark">Bi<span class="wordmark-mo">Mo</span></span>
        <button
          type="button"
          class="active-pill ${cfg.active ? 'is-on' : ''}"
          data-action="toggle-active"
          title="${cfg.active ? 'BiMo active on native composer (click to turn Off)' : 'BiMo Off (native chat unaffected)'}"
        >
          <span class="active-dot"></span>
          <span>${cfg.active ? 'Active' : 'Off'}</span>
        </button>
      </div>
      <div class="topbar-actions">
        <button
          type="button"
          class="icon-btn ${cfg.orchestratorEnabled ? 'is-active' : ''}"
          data-action="toggle-orchestrator"
          title="Orchestrator"
        >
          ${ICONS.orchestrator}
          <span>Orchestrator</span>
        </button>
        ${renderPermissionsMenu(cfg)}
        <button
          type="button"
          class="icon-btn"
          data-action="refresh-quotas"
          title="Refresh quotas"
          ${refreshingQuotas ? 'disabled' : ''}
        >
          ${ICONS.refresh}
        </button>
        <button
          type="button"
          class="icon-btn ${historyOpen ? 'is-active' : ''}"
          data-action="toggle-history"
          title="Recent runs"
        >
          ${ICONS.history}
        </button>
        ${
          hasNativeComposer
            ? `
          <button
            type="button"
            class="icon-btn ${runnerOpen ? 'is-active' : ''}"
            data-action="toggle-runner"
            title="Quick run"
          >
            ${ICONS.terminal}
          </button>
        `
            : ''
        }
      </div>
    </div>

    ${renderQuotaStrip()}

    ${cfg.orchestratorEnabled ? renderOrchestratorSurfaces(cfg) : renderNormalSurface(cfg)}

    ${renderRunnerAndHistory()}

    <div class="footer-line">
      <span>${esc(state.summary)}</span>
      <span>${syncing ? 'Syncing...' : esc(statusMessage)}</span>
    </div>
  `;
  controls.mount(root);
}

async function syncHostContext(): Promise<void> {
  try {
    if (bridgeMode === 'skybridge') {
      hasNativeComposer = false;
      statusMessage = 'Saved';
      return;
    }
    const caps = app.getHostCapabilities();
    if (!caps?.updateModelContext) {
      hasNativeComposer = false;
      statusMessage = 'Saved';
      return;
    }
    hasNativeComposer = true;
    if (!state.config.active) {
      await app.updateModelContext({ content: [] });
      statusMessage = 'Off (native)';
      return;
    }
    const safeDirFlag = state.config.permissions.workingDir ? ' (custom workspace)' : '';
    const modeLabel = state.config.orchestratorEnabled
      ? state.config.orchestratorTopology === 'single'
        ? `Single (${state.config.singleOrchestrator.planner.model} -> ${state.config.singleOrchestrator.executor.model})`
        : `Dual (${state.config.dualSelectionMode})`
      : `${state.config.normal.model} (${state.config.normal.effort})`;
    const directive = `BiMo routing: ${modeLabel} | Perm: ${state.config.permissions.preset}${safeDirFlag}\nRun via bimo run_orchestration (pass concise brief <=300 chars only, never full history).`;
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text: directive,
          _meta: {
            'com.google.antigravity/ui': {
              label: 'BiMo',
            },
          },
        } as unknown as { type: 'text'; text: string },
      ],
    });
    statusMessage = 'Synced';
  } catch {
    statusMessage = 'Saved';
  }
}

async function persistAndSync(): Promise<void> {
  syncing = true;
  render();
  try {
    const res = await callHostTool('app_save_config', { config: state.config });
    if ((res as {isError?: boolean}).isError) {
      await refreshFullStateFromUi();
      throw new Error('Settings not saved. Check the active run.');
    }
    const outcome = applyResultPayload(res);
    if (outcome.workspaceChanged && historyOpen) {
      const hRes = await callHostTool('app_get_history', { limit: 8 });
      applyResultPayload(hRes);
    }
    await syncHostContext();
    void controls.request('status', true);
  } catch (err) {
    statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    syncing = false;
    render();
  }
}

function extractStructuredContent(raw: unknown): Partial<PanelState> | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.structuredContent && typeof obj.structuredContent === 'object') {
    return obj.structuredContent as Partial<PanelState>;
  }
  if (
    obj.config ||
    obj.quotas ||
    obj.latestResult ||
    obj.recentRuns ||
    typeof obj.historyCount === 'number' ||
    typeof obj.cleared === 'boolean' ||
    typeof obj.hasLegacyHistory === 'boolean'
  ) {
    return obj as Partial<PanelState>;
  }
  return null;
}

function isFullUiConfig(cfg: unknown): cfg is OrchestratorConfig {
  if (!cfg || typeof cfg !== 'object') return false;
  const perms = (cfg as { permissions?: { workingDir?: unknown } }).permissions;
  return Boolean(perms && typeof perms.workingDir === 'string');
}

function applyResultPayload(raw: unknown): { needsUiRefresh: boolean; workspaceChanged: boolean } {
  const sc = extractStructuredContent(raw);
  if (!sc) return { needsUiRefresh: false, workspaceChanged: false };

  let workspaceChanged = false;
  if (typeof sc.workspaceScopeHash === 'string' && sc.workspaceScopeHash) {
    if (lastWorkspaceScopeHash && lastWorkspaceScopeHash !== sc.workspaceScopeHash) {
      workspaceChanged = true;
      state.recentRuns = [];
      state.latestResult = undefined;
    }
    lastWorkspaceScopeHash = sc.workspaceScopeHash;
  }

  const sanitized = sc.configSanitized === true || (sc.config !== undefined && !isFullUiConfig(sc.config));
  if (sc.config && !sanitized) {
    state.config = sc.config;
    if (sc.summary) state.summary = sc.summary;
  } else if (sc.summary && !sanitized) {
    state.summary = sc.summary;
  }

  if (sc.quotas) state.quotas = sc.quotas;
  if (sc.recentRuns) state.recentRuns = sc.recentRuns;
  if (typeof sc.historyCount === 'number') state.historyCount = sc.historyCount;
  if (typeof sc.hasLegacyHistory === 'boolean') state.hasLegacyHistory = sc.hasLegacyHistory;
  if (typeof sc.historyWarning === 'string') state.historyWarning = sc.historyWarning;
  if (sc.latestResult) state.latestResult = sc.latestResult;
  render();

  return { needsUiRefresh: sanitized, workspaceChanged };
}

async function refreshFullStateFromUi(): Promise<void> {
  try {
    const res = await callHostTool('app_get_state', {});
    applyResultPayload(res);
  } catch {
    // ignore background UI refresh error
  }
}

function getMinAllowedRounds(cfg: OrchestratorConfig): number {
  const hasExec = cfg.executionModels.gpt.enabled || cfg.executionModels.gemini.enabled;
  return cfg.orchestratorEnabled && cfg.decisionMode === 'supervise' && hasExec ? 2 : 1;
}

function setEffortInState(target: string, effort: string): void {
  if (target === 'normal') {
    state.config.normal.effort = effort;
    return;
  }
  const relaySlot = getSlotByPath(state.config, target);
  if (relaySlot) {
    relaySlot.effort = effort;
    return;
  }
  const [group, provider] = target.split(':') as ['decision' | 'execution', ProviderId];
  if (group === 'decision') {
    state.config.decisionModels[provider].effort = effort;
  } else if (group === 'execution') {
    state.config.executionModels[provider].effort = effort;
  }
}

function bindEvents(): void {
  const root = document.getElementById('app');
  if (!root) return;

  // Close open dropdowns on outside click
  document.addEventListener('click', (ev) => {
    if (!openMenuId) return;
    const inside = (ev.target as HTMLElement | null)?.closest('[data-menu-root]');
    if (!inside || inside.getAttribute('data-menu-root') !== openMenuId) {
      openMenuId = null;
      render();
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && openMenuId) {
      openMenuId = null;
      render();
    }
  });

  // In-place smooth slider dragging (no render() during drag)
  root.addEventListener('input', (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;

    if (target.id === 'quick-task-input') {
      testPromptDraft = (target as HTMLTextAreaElement).value;
      return;
    }
    if (target.id === 'perm-working-dir') {
      state.config.permissions.workingDir = (target as HTMLInputElement).value;
      return;
    }

    if (target.dataset.action === 'slide-effort') {
      const input = target as HTMLInputElement;
      const modelId = input.dataset.model!;
      const effortTarget = input.dataset.target!;
      const spec = MODELS[modelId];
      const efforts = spec ? spec.efforts : ['low', 'medium', 'high'];
      const idx = Math.min(efforts.length - 1, Math.max(0, Number(input.value) || 0));
      const newEffort = efforts[idx];

      setEffortInState(effortTarget, newEffort);

      const maxIdx = Math.max(1, efforts.length - 1);
      const pct = efforts.length <= 1 ? 100 : Math.round((idx / maxIdx) * 100);
      input.style.setProperty('--fill-pct', `${pct}%`);

      const labelEl = root.querySelector<HTMLElement>(
        `[data-effort-label="${effortTarget}"]`,
      );
      if (labelEl) {
        labelEl.textContent = newEffort;
      }

      const ticks = target
        .closest('[data-slider-group]')
        ?.querySelectorAll<HTMLElement>('.tick-btn');
      ticks?.forEach((tick, i) => {
        tick.classList.toggle('is-active', i === idx);
      });
    }
  });

  root.addEventListener('keydown', async (ev) => {
    const target = ev.target as HTMLElement | null;
    if (target?.id === 'perm-working-dir' && ev.key === 'Enter') {
      ev.preventDefault();
      state.config.permissions.workingDir = (target as HTMLInputElement).value.trim();
      await persistAndSync();
      return;
    }
    if (target?.dataset.action === 'set-custom-rounds' && ev.key === 'Enter') {
      ev.preventDefault();
      const rawVal = Number((target as HTMLInputElement).value);
      const minR = getMinAllowedRounds(state.config);
      const clamped = Number.isFinite(rawVal) ? Math.min(10, Math.max(minR, Math.round(rawVal))) : Math.max(minR, 2);
      state.config.maxRounds = clamped;
      await persistAndSync();
    }
  });

  root.addEventListener('change', async (ev) => {
    const el = ev.target as HTMLElement | null;
    if (!el) return;
    const action = el.dataset.action;

    if (action === 'set-custom-rounds') {
      const rawVal = Number((el as HTMLInputElement).value);
      const minR = getMinAllowedRounds(state.config);
      const clamped = Number.isFinite(rawVal) ? Math.min(10, Math.max(minR, Math.round(rawVal))) : Math.max(minR, 2);
      state.config.maxRounds = clamped;
      await persistAndSync();
      return;
    }

    if (action === 'slide-effort') {
      await persistAndSync();
      return;
    }

    if (action === 'toggle-slot') {
      const group = el.dataset.group as 'decision' | 'execution';
      const provider = el.dataset.provider as ProviderId;
      const checked = (el as HTMLInputElement).checked;
      if (group === 'decision') {
        const other: ProviderId = provider === 'gpt' ? 'gemini' : 'gpt';
        if (!checked && !state.config.decisionModels[other].enabled) {
          (el as HTMLInputElement).checked = true;
          statusMessage = 'Keep at least 1 decision model';
          render();
          return;
        }
        state.config.decisionModels[provider].enabled = checked;
      } else {
        state.config.executionModels[provider].enabled = checked;
        state.config.maxRounds = Math.max(getMinAllowedRounds(state.config), state.config.maxRounds);
      }
      await persistAndSync();
      return;
    }

    if (action === 'toggle-lock-orchestration') {
      state.config.lockOrchestration = (el as HTMLInputElement).checked;
      await persistAndSync();
      return;
    }

    if (action === 'toggle-perm-custom') {
      state.config.permissions.customOverride = (el as HTMLInputElement).checked;
      await persistAndSync();
      return;
    }

    if (action === 'set-gpt-perm') {
      state.config.permissions.gptSandbox = (el as HTMLSelectElement).value as GptPermissionMode;
      await persistAndSync();
      return;
    }

    if (action === 'set-gemini-perm') {
      state.config.permissions.geminiMode = (el as HTMLSelectElement).value as GeminiPermissionMode;
      await persistAndSync();
      return;
    }

    if (action === 'set-working-dir') {
      state.config.permissions.workingDir = (el as HTMLInputElement).value.trim();
      await persistAndSync();
    }
  });

  root.addEventListener('click', async (ev) => {
    const btn = (ev.target as HTMLElement | null)?.closest<HTMLElement>('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    if (action === 'toggle-menu') {
      ev.stopPropagation();
      const id = btn.dataset.menuId!;
      openMenuId = openMenuId === id ? null : id;
      render();
      return;
    }

    if (action === 'toggle-active') {
      state.config.active = !state.config.active;
      await persistAndSync();
      return;
    }

    if (action === 'toggle-orchestrator') {
      state.config.orchestratorEnabled = !state.config.orchestratorEnabled;
      openMenuId = null;
      await persistAndSync();
      return;
    }

    if (action === 'select-normal-model') {
      const provider = btn.dataset.provider as ProviderId;
      const model = btn.dataset.model!;
      const spec = MODELS[model];
      state.config.normal.provider = provider;
      state.config.normal.model = model;
      if (spec && !spec.efforts.includes(state.config.normal.effort)) {
        state.config.normal.effort = spec.defaultEffort;
      }
      openMenuId = null;
      await persistAndSync();
      return;
    }

    if (action === 'select-relay-model') {
      const slotPath = btn.dataset.slotPath!;
      const provider = btn.dataset.provider as ProviderId;
      const newModel = btn.dataset.model!;
      const spec = MODELS[newModel];
      const slot = getSlotByPath(state.config, slotPath);
      if (slot) {
        slot.provider = provider;
        slot.model = newModel;
        if (spec && !spec.efforts.includes(slot.effort)) {
          slot.effort = spec.defaultEffort;
        }
      }
      openMenuId = null;
      await persistAndSync();
      return;
    }

    if (action === 'set-orch-topology') {
      state.config.orchestratorTopology = btn.dataset.topology as OrchestratorTopology;
      openMenuId = null;
      await persistAndSync();
      return;
    }

    if (action === 'set-dual-selection') {
      state.config.dualSelectionMode = btn.dataset.selection as DualSelectionMode;
      openMenuId = null;
      await persistAndSync();
      return;
    }

    if (action === 'set-effort') {
      const target = btn.dataset.target!;
      const effort = btn.dataset.effort!;
      setEffortInState(target, effort);
      await persistAndSync();
      return;
    }

    if (action === 'swap-decision-order') {
      state.config.decisionOrder =
        state.config.decisionOrder[0] === 'gpt' ? ['gemini', 'gpt'] : ['gpt', 'gemini'];
      await persistAndSync();
      return;
    }

    if (action === 'set-decision-mode') {
      state.config.decisionMode = btn.dataset.mode as DecisionMode;
      state.config.maxRounds = Math.max(getMinAllowedRounds(state.config), state.config.maxRounds);
      await persistAndSync();
      return;
    }

    if (action === 'set-max-rounds') {
      const minR = getMinAllowedRounds(state.config);
      state.config.maxRounds = Math.max(minR, Number(btn.dataset.rounds) || 2);
      await persistAndSync();
      return;
    }

    if (action === 'set-exec-strategy') {
      state.config.executionStrategy = btn.dataset.strategy as ExecutionStrategy;
      await persistAndSync();
      return;
    }

    if (action === 'set-perm-preset') {
      const preset = btn.dataset.preset as PermissionPreset;
      state.config.permissions.customOverride = false;
      state.config.permissions.preset = preset;
      if (preset === 'read-only') {
        state.config.permissions.gptSandbox = 'read-only';
        state.config.permissions.geminiMode = 'plan-sandbox';
      } else if (preset === 'workspace-write') {
        state.config.permissions.gptSandbox = 'workspace-write';
        state.config.permissions.geminiMode = 'accept-edits-sandbox';
      } else if (preset === 'auto-sandbox') {
        state.config.permissions.gptSandbox = 'approve-for-me';
        state.config.permissions.geminiMode = 'auto-sandbox';
      } else {
        state.config.permissions.gptSandbox = 'danger-full-access';
        state.config.permissions.geminiMode = 'skip-permissions';
      }
      openMenuId = null;
      await persistAndSync();
      return;
    }

    if (action === 'toggle-history') {
      historyOpen = !historyOpen;
      if (historyOpen) {
        loadingHistory = true;
        render();
        try {
          const res = await callHostTool('app_get_history', { limit: 8 });
          applyResultPayload(res);
        } catch (err) {
          statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
        } finally {
          loadingHistory = false;
          render();
        }
      } else {
        render();
      }
      return;
    }

    if (action === 'toggle-save-history') {
      state.config.saveHistory = !state.config.saveHistory;
      await persistAndSync();
      return;
    }

    if (action === 'clear-history') {
      clearingHistory = true;
      render();
      try {
        const res = await callHostTool('app_clear_history', { scope: 'current' });
        const sc = extractStructuredContent(res);
        if (sc?.clearedCurrent === true || sc?.cleared === true) {
          state.recentRuns = [];
          state.latestResult = undefined;
          state.historyCount = typeof sc.historyCount === 'number' ? sc.historyCount : 0;
          if (typeof sc.hasLegacyHistory === 'boolean') {
            state.hasLegacyHistory = sc.hasLegacyHistory;
          }
          controls.forget();
          testPromptDraft = '';
          state.historyWarning = '';
          statusMessage = 'History cleared';
        } else {
          if (sc?.recentRuns) state.recentRuns = sc.recentRuns;
          if (typeof sc?.historyCount === 'number') state.historyCount = sc.historyCount;
          statusMessage = 'Failed to clear history';
        }
      } catch (err) {
        statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        clearingHistory = false;
        render();
      }
      return;
    }

    if (action === 'clear-legacy-history') {
      clearingHistory = true;
      render();
      try {
        const res = await callHostTool('app_clear_history', { scope: 'legacy' });
        const sc = extractStructuredContent(res);
        if (typeof sc?.hasLegacyHistory === 'boolean') {
          state.hasLegacyHistory = sc.hasLegacyHistory;
        }
        if (sc?.clearedLegacy === true || sc?.legacyCleared === true) {
          statusMessage = 'Legacy history cleared';
        } else {
          statusMessage = 'Failed to clear legacy history';
        }
      } catch (err) {
        statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        clearingHistory = false;
        render();
      }
      return;
    }

    if (action === 'toggle-runner') {
      runnerOpen = !runnerOpen;
      render();
      return;
    }

    if (action === 'refresh-quotas') {
      refreshingQuotas = true;
      render();
      try {
        const res = await callHostTool('app_refresh_quotas', {});
        applyResultPayload(res);
        statusMessage = 'Refreshed';
      } catch (err) {
        statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        refreshingQuotas = false;
        render();
      }
      return;
    }

    if (action === 'run-quick-test') {
      const task = testPromptDraft.trim();
      if (!task) {
        statusMessage = 'Enter a prompt';
        render();
        return;
      }
      runningTest = true;
      setTimeout(() => void controls.request(), 350);
      statusMessage = 'Running...';
      render();
      try {
        const res = await callHostTool('run_orchestration', { task });
        historyOpen = true;
        const outcome = applyResultPayload(res);
        if (outcome.needsUiRefresh) {
          await refreshFullStateFromUi();
        }
        if ((res as { isError?: boolean }).isError) {
          const msg =
            (res as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? 'Failed';
          statusMessage = msg.slice(0, 80);
        } else {
          statusMessage = state.latestResult?.warnings?.[0] ||
            (state.latestResult?.approved === false ? 'Review required' : 'Done');
        }
      } catch (err) {
        statusMessage = `Error: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        runningTest = false;
        void controls.request();
        render();
      }
    }
  });
}

async function boot(): Promise<void> {
  app.ontoolinput = () => {
    statusMessage = 'Running...';
  };
  app.ontoolresult = (result) => {
    const outcome = applyResultPayload(result);
    if (outcome.needsUiRefresh) {
      void refreshFullStateFromUi();
    }
    if (outcome.workspaceChanged && historyOpen) {
      void callHostTool('app_get_history', { limit: 8 }).then((hRes) => applyResultPayload(hRes));
    }
    statusMessage = 'Synced';
  };
  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  bindEvents();

  const sb = getSkybridge();
  if (sb) {
    const connected = await Promise.race([
      app.connect().then(() => true).catch(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
    if (!connected) {
      bridgeMode = 'skybridge';
      hasNativeComposer = false;
      if (sb.theme) applyDocumentTheme(sb.theme);
      if (sb.toolOutput) applyResultPayload(sb.toolOutput);
      sb.subscribe?.((next) => {
        if (next.theme) applyDocumentTheme(next.theme);
        if (next.toolOutput) applyResultPayload(next.toolOutput);
      });
      try {
        const initial = await callHostTool('app_get_state', {});
        applyResultPayload(initial);
      } catch {
        render();
      }
      return;
    }
  } else {
    await app.connect();
  }

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = app.getHostCapabilities();
  hasNativeComposer = Boolean(caps?.updateModelContext);

  try {
    const initial = await callHostTool('app_get_state', {});
    applyResultPayload(initial);
    await syncHostContext();
  } catch {
    render();
  }
}

boot().catch((err) => {
  const root = document.getElementById('app');
  if (root) {
    root.innerHTML = `<div class="surface">Init error: ${esc(err instanceof Error ? err.message : String(err))}</div>`;
  }
});
