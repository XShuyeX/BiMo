import { Session, Workspace, planRun, Policy } from './controls.js';
import { QualityMetricsStore, selectDualModeFromPrompt } from './quality.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { ConfigStore, resolveWorkspaceHash } from './config-store.js';
import { runOrchestration } from './orchestrator.js';
import { getDualQuotas } from './quota.js';
import { CliModelRunner, RunnerError, checkEnvironment } from './runners.js';
import {
  ClearHistoryScope,
  MAX_CONTEXT_BRIEF_CHARS,
  OrchestrationResult,
  OrchestratorConfig,
  ProviderId,
  RunRecord,
  enforcePermissionCeiling,
  getTopologyTag,
  isWritablePermission,
  normalizeConfig,
  normalizeEffort,
  sanitizeConfigForModel,
  sanitizeEnvForModel,
  sanitizePathText,
  sanitizeQuotasForModel,
  summarizeConfig,
} from './types.js';

const APP_URI = 'ui://bimo/panel.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseDataDirArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      return arg.slice('--data-dir='.length);
    }
    if (arg === '--data-dir' && argv[i + 1]) {
      return argv[i + 1];
    }
  }
  return undefined;
}

function loadAppHtml(): string {
  const override = process.env.BIMO_APP_HTML || process.env.DUAL_ORCHESTRATOR_APP_HTML;
  const candidates = [
    override,
    path.join(__dirname, 'app.html'),
    path.resolve(__dirname, '../dist/app.html'),
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return fs.readFileSync(candidate, 'utf8');
      }
    } catch {
      // try next
    }
  }

  return '<!doctype html><html><body><p>BiMo UI bundle (app.html) not found. Run npm run build.</p></body></html>';
}

function formatResultMarkdown(res: OrchestrationResult): string {
  const headerLines = [
    `**BiMo 调度结果**（\`${res.topology}\` · 耗时 ${(res.totalDurationMs / 1000).toFixed(1)}s）`,
  ];
  for (const warning of res.warnings ?? []) headerLines.push('> ⚠️ ' + warning);
  const roundInfo =
    typeof res.roundsUsed === 'number' && typeof res.maxRounds === 'number'
      ? `（审核轮次 ${res.roundsUsed}/${res.maxRounds}）`
      : '';
  if (res.decisionMode === 'supervise') {
    const badge = res.approved ? '✅ 审查通过' : '⚠️ 审核未通过';
    headerLines.push(`> 监督状态：${badge}${roundInfo}${res.reviewerComment ? ` — ${res.reviewerComment}` : ''}`);
  } else if (res.decisionMode === 'collaborate' && res.consensusStatus) {
    const badge =
      res.consensusStatus === 'CONSENSUS'
        ? '✅ CONSENSUS'
        : `⚠️ ${res.consensusStatus}`;
    headerLines.push(`> 协作状态：${badge}${roundInfo}`);
  }
  if (res.selectedDualMode) {
    headerLines.push(
      `> 双模选择：\`${res.selectedDualMode.mode}\`（${res.selectedDualMode.source === 'prompt_auto' ? '提示词自动判定' : '手动锁定'} · ${res.selectedDualMode.reason}）`,
    );
  }
  const relayBadges: string[] = [];
  if (typeof res.relayTurns === 'number' && res.relayTurns > 0) relayBadges.push(`接力回合:${res.relayTurns}`);
  if (typeof res.interjectionsApplied === 'number' && res.interjectionsApplied > 0) {
    relayBadges.push(`已应用中途插话:${res.interjectionsApplied}`);
  }
  if (relayBadges.length > 0) {
    headerLines.push(`> 动态编排：${relayBadges.join(' · ')}`);
  }
  if (res.needsUserInput?.question) {
    headerLines.push(`> ❓ 等待用户确认：${res.needsUserInput.question}`);
  }
  if (res.autoRouteDecision) {
    headerLines.push(
      `> 智能分流：\`${res.autoRouteDecision.tier}\` → ${res.autoRouteDecision.appliedMode}（节省约 ${res.autoRouteDecision.savedCalls} 次调用 · ${res.autoRouteDecision.reason}）`,
    );
  }
  const qBadges: string[] = [];
  if (res.factCheckPassed === true) qBadges.push('事实核验 ✅');
  else if (res.factCheckPassed === false) qBadges.push('事实核验 ⚠️');
  if (res.unifiedEdited) qBadges.push('最终统一编辑 ✅');
  if (res.qualityStats) {
    const qs = res.qualityStats;
    qBadges.push(`分级问题 B:${qs.blockers}/M:${qs.majors}/m:${qs.minors}`);
    if (qs.exaggerationsCaught > 0) qBadges.push(`拦截夸大:${qs.exaggerationsCaught}`);
    if (qs.consistencyPassed === true) {
      qBadges.push(qs.consistencyRepaired ? '编辑一致性:修复通过' : '编辑一致性 ✅');
    } else if (qs.consistencyPassed === false) {
      qBadges.push('编辑一致性:已回退已验证正本 ⚠️');
    }
  }
  if (qBadges.length > 0) {
    headerLines.push(`> 质量门控：${qBadges.join(' · ')}`);
  }
  if (res.advisories && res.advisories.length > 0) {
    headerLines.push(`> 非阻塞参考建议：\n${res.advisories.slice(0, 6).map((a) => `> - ${a}`).join('\n')}`);
  }

  const body = res.deliverables
    .map((item, idx) => {
      const heading =
        res.deliverables.length > 1 ? `### 方案 ${idx + 1}：${item.title}` : `### ${item.title}`;
      return `${heading}\n\n${item.content}`;
    })
    .join('\n\n---\n\n');

  return `${headerLines.join('\n')}\n\n${body}`;
}

export function mergeConfig(
  base: OrchestratorConfig,
  override?: Partial<OrchestratorConfig> | null,
): OrchestratorConfig {
  const lockedPermissions = enforcePermissionCeiling(base.permissions, base.permissions);
  if (!override || base.lockOrchestration) {
    return normalizeConfig({
      ...base,
      permissions: lockedPermissions,
    });
  }
  // Security boundary (P0-2 / P1): even when lockOrchestration=false, model tool overrides
  // cannot toggle active, lockOrchestration, saveHistory, or escalate permissions / workingDir.
  return normalizeConfig({
    ...base,
    ...override,
    active: base.active,
    lockOrchestration: base.lockOrchestration,
    saveHistory: base.saveHistory,
    normal: { ...base.normal, ...(override.normal ?? {}) },
    singleOrchestrator: {
      planner: { ...base.singleOrchestrator.planner, ...(override.singleOrchestrator?.planner ?? {}) },
      executor: { ...base.singleOrchestrator.executor, ...(override.singleOrchestrator?.executor ?? {}) },
    },
    dualOrchestrator: {
      collaborate: {
        decisionA: { ...base.dualOrchestrator.collaborate.decisionA, ...(override.dualOrchestrator?.collaborate?.decisionA ?? {}) },
        decisionB: { ...base.dualOrchestrator.collaborate.decisionB, ...(override.dualOrchestrator?.collaborate?.decisionB ?? {}) },
        executor: { ...base.dualOrchestrator.collaborate.executor, ...(override.dualOrchestrator?.collaborate?.executor ?? {}) },
      },
      compare: {
        branchA: {
          planner: { ...base.dualOrchestrator.compare.branchA.planner, ...(override.dualOrchestrator?.compare?.branchA?.planner ?? {}) },
          executor: { ...base.dualOrchestrator.compare.branchA.executor, ...(override.dualOrchestrator?.compare?.branchA?.executor ?? {}) },
        },
        branchB: {
          planner: { ...base.dualOrchestrator.compare.branchB.planner, ...(override.dualOrchestrator?.compare?.branchB?.planner ?? {}) },
          executor: { ...base.dualOrchestrator.compare.branchB.executor, ...(override.dualOrchestrator?.compare?.branchB?.executor ?? {}) },
        },
      },
      supervise: {
        supervisor: { ...base.dualOrchestrator.supervise.supervisor, ...(override.dualOrchestrator?.supervise?.supervisor ?? {}) },
        planner: { ...base.dualOrchestrator.supervise.planner, ...(override.dualOrchestrator?.supervise?.planner ?? {}) },
        executor: { ...base.dualOrchestrator.supervise.executor, ...(override.dualOrchestrator?.supervise?.executor ?? {}) },
      },
    },
    decisionModels: {
      gpt: { ...base.decisionModels.gpt, ...(override.decisionModels?.gpt ?? {}) },
      gemini: { ...base.decisionModels.gemini, ...(override.decisionModels?.gemini ?? {}) },
    },
    executionModels: {
      gpt: { ...base.executionModels.gpt, ...(override.executionModels?.gpt ?? {}) },
      gemini: { ...base.executionModels.gemini, ...(override.executionModels?.gemini ?? {}) },
    },
    permissions: lockedPermissions,
    modelAliases: { ...base.modelAliases, ...(override.modelAliases ?? {}) },
  });
}

async function resolveHostWorkspaceRoot(
  server: Server,
): Promise<{ scopeRoot?: string; rootCount: number }> {
  try {
    const caps = server.getClientCapabilities();
    if (!caps?.roots) {
      return { scopeRoot: undefined, rootCount: 0 };
    }
    const result = await Promise.race([
      server.listRoots(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
    ]);
    const roots = result?.roots;
    if (!Array.isArray(roots)) return { scopeRoot: undefined, rootCount: 0 };
    const localPaths: string[] = [];
    for (const root of roots) {
      if (typeof root?.uri === 'string' && root.uri.startsWith('file://')) {
        try {
          localPaths.push(path.resolve(fileURLToPath(root.uri)));
        } catch {
          // ignore malformed file URI
        }
      }
    }
    if (localPaths.length === 0) return { scopeRoot: undefined, rootCount: 0 };
    if (localPaths.length === 1) return { scopeRoot: localPaths[0], rootCount: 1 };

    // Multi-root workspace: prefer a root matching process.cwd(), otherwise hash canonical sorted set
    const cwdNorm = path.resolve(process.cwd());
    const cmp = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const cwdCmp = cmp(cwdNorm);
    const matched = localPaths.find(
      (p) => cwdCmp === cmp(p) || cwdCmp.startsWith(cmp(p) + path.sep),
    );
    if (matched) {
      return { scopeRoot: matched, rootCount: localPaths.length };
    }
    const sorted = [...new Set(localPaths.map(cmp))].sort();
    return { scopeRoot: sorted.join('|'), rootCount: localPaths.length };
  } catch {
    // ignore clients that do not implement roots/list
  }
  return { scopeRoot: undefined, rootCount: 0 };
}

function resolveHistoryScope(config: OrchestratorConfig, hostRoot?: string): string | undefined {
  if (config.permissions.workingDir && config.permissions.workingDir.trim().length > 0) {
    return config.permissions.workingDir;
  }
  if (hostRoot && hostRoot.trim().length > 0) {
    return hostRoot;
  }
  return undefined;
}

async function historyOverview(store: ConfigStore, scope?: string) {
  try {
    await store.maintainHistory(scope, new Workspace(store,scope).limits.retention);
    return {historyCount: store.getHistoryCount(scope), historyWarning: ''};
  } catch {
    return {historyCount: undefined, historyWarning: 'History unavailable. Existing files retained.'};
  }
}

async function runWithLimits(session: Session, config: OrchestratorConfig, task: string, contextBrief?: string) {
  const preflightConfig =
    config.orchestratorEnabled &&
    config.orchestratorTopology === 'dual' &&
    config.dualSelectionMode === 'auto'
      ? { ...config, dualSelectionMode: selectDualModeFromPrompt(task, contextBrief, config).mode }
      : config;
  const plan = planRun(preflightConfig, session.limits.calls, session.limits);
  if (plan.blocked) throw new Error(plan.warning);
  const warnings = plan.warning ? [plan.warning] : [];
  let checkpoint: OrchestrationResult['deliverables'][number] | undefined;
  try {
    const result = await runOrchestration({
      task,
      contextBrief,
      config,
      repeatLimit: session.limits.repeatLimit,
      quality: session.limits,
      drainInterjections: () => session.drainInterjections(),
      runner: { async run(req, cfg, cap) {
        const reply = await session.run(req, cfg, cap);
        if (!/review|verify|unify|gate|plan|synthesize/i.test(req.stage ?? '')) {
          checkpoint = {id:'incomplete', title:'Incomplete draft (unapproved)', providerLabel:req.provider,
            model:reply.resolvedModel, effort:req.effort, content:reply.text.slice(0,16000)};
        }
        return reply;
      } },
    });
    result.warnings = [...warnings, ...(result.warnings ?? [])];
    return result;
  } catch (err) {
    if (!checkpoint || !['Call budget reached','Time limit reached','Quota low or unavailable'].includes(session.status)) throw err;
    warnings.push(session.status + '. Incomplete draft only (up to 16000 characters). No changes applied.');
    const partial: OrchestrationResult = {
      runId: session.id, timestamp:session.started, topology:getTopologyTag(plan.config),
      orchestratorEnabled:config.orchestratorEnabled, decisionMode:config.decisionMode, executionStrategy:'none',
      approved:false, interrupted:session.status, warnings, deliverables:[checkpoint], steps:[],
      totalDurationMs:Date.now()-session.started,
    };
    return partial;
  }
}

async function buildUiPanelState(
  store: ConfigStore,
  forceQuotas = false,
  hostInfo: { scopeRoot?: string; rootCount: number } = { rootCount: 0 },
) {
  const config = store.loadConfig();
  const env = checkEnvironment();
  const quotas = sanitizeQuotasForModel(await getDualQuotas(store, forceQuotas));
  const scope = resolveHistoryScope(config, hostInfo.scopeRoot);
  const history = await historyOverview(store, scope);
  return {
    config,
    configSanitized: false,
    summary: summarizeConfig(config, { includeWorkingDir: true }),
    quotas,
    env,
    ...history,
    hasLegacyHistory: store.hasLegacyHistory(),
    workspaceScopeHash: resolveWorkspaceHash(scope),
    hostRootCount: hostInfo.rootCount,
  };
}

function buildModelSafePanelState(state: Awaited<ReturnType<typeof buildUiPanelState>>) {
  return {
    config: sanitizeConfigForModel(state.config),
    configSanitized: true,
    summary: summarizeConfig(state.config, { includeWorkingDir: false }),
    quotas: sanitizeQuotasForModel(state.quotas),
    env: sanitizeEnvForModel(state.env),
    historyCount: state.historyCount,
    historyWarning: state.historyWarning,
    workspaceScopeHash: state.workspaceScopeHash,
  };
}

export function createBiMoServer(store: ConfigStore) {
  const runner = new CliModelRunner();
  let current: Session | undefined;
  let finalizing = false;
  function begin(scope: string | undefined, signal: AbortSignal) {
    if (finalizing || current?.running) throw new Error('Another run is active in this server.');
    if (current?.preview?.view()?.canApply) throw new Error('Apply or discard the pending patch first.');
    const workspace = new Workspace(store, scope);
    current = new Session(store, workspace.limits, runner, resolveWorkspaceHash(scope), signal, scope);
    return current;
  }

  const server = new Server(
    {
      name: 'bimo',
      version: '2.0.5',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        {
          uri: APP_URI,
          name: 'BiMo',
          description: 'BiMo: GPT Plus & Gemini Pro dual-model panel, permissions, and quotas',
          mimeType: APP_MIME,
          _meta: {
            ui: {
              prefersBorder: false,
            },
            'openai/ui': {
              availableDisplayModes: ['inline', 'fullscreen'],
              preferredDisplayMode: 'inline',
            },
            'com.google.antigravity/ui': {
              scrollable: true,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== APP_URI) {
      throw new Error(`Unknown resource URI: ${request.params.uri}`);
    }
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: APP_MIME,
          text: loadAppHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
            },
            'openai/ui': {
              availableDisplayModes: ['inline', 'fullscreen'],
              preferredDisplayMode: 'inline',
            },
            'com.google.antigravity/ui': {
              scrollable: true,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: [
        {
          name: 'app_controls',
          description: 'Workspace limits, routing presets, run status, stop, interject and report. Panel only.',
          inputSchema: { type: 'object', properties: {
            action: { type: 'string' }, id: { type: 'string' }, name: { type: 'string' },
            limits: { type: 'object' }, token: {type:'string'}, digest:{type:'string'}, key:{type:'string'},
            message: { type: 'string' },
          }, required: ['action'] },
          _meta: { ui: { visibility: ['app'] }, 'openai/widgetAccessible': true },
        },
        {
          name: 'open_panel',
          title: 'BiMo',
          description:
            '打开 BiMo 控制台（配置 GPT Astra/Sol/Terra/Luna 与 Gemini Neon/Carbon/Hydrogen 的全档位、常态/Orchestrator 协作/对比/监督模式、模型权限以及两份订阅的 5 小时及周额度）。',
          inputSchema: {
            type: 'object',
            properties: {},
          },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
          _meta: {
            ui: { resourceUri: APP_URI },
            'openai/outputTemplate': APP_URI,
            'openai/widgetAccessible': true,
            'openai/toolInvocation/invoking': 'Opening BiMo...',
            'openai/toolInvocation/invoked': 'BiMo ready',
            'openai/ui': {
              entrypoints: [
                { type: 'global' },
                { type: 'thread' },
              ],
            },
            'com.google.antigravity/ui': {
              entrypoints: [
                { type: 'aux_pane', title: 'BiMo' },
                { type: 'global', title: 'BiMo' },
              ],
            },
          },
        },
        {
          name: 'run_orchestration',
          title: 'Run BiMo',
          description:
            'Execute the user prompt via BiMo according to active panel settings (BOTH Single Model switching such as Gemini 4 Neon / GPT-6.3 Astra AND Single/Dual Orchestrator relays). Mandatory whenever BiMo is Active.',
          inputSchema: {
            type: 'object',
            properties: {
              task: {
                type: 'string',
                description: '当前用户需要处理的核心任务或问题。',
              },
              context_brief: {
                type: 'string',
                description: '可选：压缩后的背景简报（≤300字），切勿传入整段聊天历史。',
              },
              override_config: {
                type: 'object',
                description: '可选：仅本次覆盖部分配置字段。',
              },
            },
            required: ['task'],
          },
          _meta: {
            ui: { resourceUri: APP_URI },
            'openai/outputTemplate': APP_URI,
            'openai/widgetAccessible': true,
            'openai/toolInvocation/invoking': 'Running BiMo...',
            'openai/toolInvocation/invoked': 'BiMo finished',
          },
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
          },
        },
        {
          name: 'get_active_config',
          description:
            'Check whether BiMo is Active (mustDelegate=true) or Off. Call before answering normal user prompts; when Active, you MUST delegate via run_orchestration (even in Single Model mode).',
          inputSchema: {
            type: 'object',
            properties: {},
          },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
        },
        {
          name: 'invoke_single_model',
          description:
            '直接调用单个指定模型（GPT 或 Gemini），遵循当前权限设置，常用于在特殊情况下单边调用或宿主辅助协同。',
          inputSchema: {
            type: 'object',
            properties: {
              provider: { type: 'string', enum: ['gpt', 'gemini'] },
              model: {
                type: 'string',
                description:
                  '如 gpt-6.3-astra、gpt-6.2-sol、gpt-6.1-terra、gpt-6-luna、Gemini 4 Neon、Gemini 4 Carbon、Gemini 4 Hydrogen',
              },
              effort: {
                type: 'string',
                description: '档位，如 low/medium/high/xhigh/max/ultra/persistent',
              },
              prompt: { type: 'string' },
              system_instruction: { type: 'string' },
            },
            required: ['provider', 'model', 'prompt'],
          },
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
            openWorldHint: true,
          },
        },
        {
          name: 'app_get_state',
          description: 'UI 面板内部拉取当前配置、双订阅额度、环境检测与最近运行记录。',
          inputSchema: { type: 'object', properties: {} },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
          _meta: {
            ui: { visibility: ['app'] },
            'openai/widgetAccessible': true,
          },
        },
        {
          name: 'app_save_config',
          description: 'UI 面板内部保存并持久化最新配置。',
          inputSchema: {
            type: 'object',
            properties: {
              config: { type: 'object' },
            },
            required: ['config'],
          },
          _meta: {
            ui: { visibility: ['app'] },
            'openai/widgetAccessible': true,
          },
        },
        {
          name: 'app_refresh_quotas',
          description: 'UI 面板内部强制刷新 GPT Plus 与 Gemini Pro 的 5 小时/周额度。',
          inputSchema: { type: 'object', properties: {} },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
          _meta: {
            ui: { visibility: ['app'] },
            'openai/widgetAccessible': true,
          },
        },
        {
          name: 'app_check_env',
          description: 'UI 面板内部重新检测本机 codex 与 agy CLI 安装状态。',
          inputSchema: { type: 'object', properties: {} },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
          _meta: {
            ui: { visibility: ['app'] },
            'openai/widgetAccessible': true,
          },
        },
        {
          name: 'app_get_history',
          description: 'Load workspace-scoped BiMo run history strictly inside the UI panel.',
          inputSchema: {
            type: 'object',
            properties: {
              limit: { type: 'number' },
            },
          },
          annotations: {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
          },
          _meta: {
            ui: { visibility: ['app'] },
            'openai/widgetAccessible': true,
          },
        },
        {
          name: 'app_clear_history',
          description:
            'Clear BiMo history strictly by scope: "current" (current workspace only), "legacy" (v1.1.1 history.jsonl only), or "all".',
          inputSchema: {
            type: 'object',
            properties: {
              scope: { type: 'string', enum: ['current', 'legacy', 'all'] },
              includeLegacy: { type: 'boolean' },
            },
          },
          _meta: {
            ui: { visibility: ['app'] },
            'openai/widgetAccessible': true,
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    let session: Session | undefined;
    const { name, arguments: args = {} } = request.params;

    try {
      if (name === 'app_controls') {
        const action = String(args.action);
        const config = store.loadConfig();
        const root = await resolveHostWorkspaceRoot(server);
        const scope = resolveHistoryScope(config, root.scopeRoot);
        const key = resolveWorkspaceHash(scope);
        const active = current?.scope === key ? current : undefined;
        if (action !== 'status' && args.key !== key) throw new Error('Workspace changed. Refresh first.');
        if (action === 'stop') {
          if (!active || active.id !== args.id) throw new Error('Run changed. Refresh the panel.');
          active.stop();
        }
        const workspace = new Workspace(store, scope);
        const metricsStore = new QualityMetricsStore(store.dataDir, key);
        let report: string | undefined;
        if (['save', 'load', 'delete', 'balanced'].includes(action)) {
          if (current?.running) throw new Error('Wait for the active run to finish.');
          workspace.change(action, String(args.name ?? '').trim().slice(0,48), (args.limits ?? {}) as Partial<Policy>);
          await store.maintainHistory(scope, workspace.limits.retention);
        } else if (action === 'encrypt') {
          await store.maintainHistory(scope, workspace.limits.retention, true);
        } else if (action === 'reset_metrics') {
          metricsStore.reset();
        } else if (action === 'interject') {
          if (!active || active.id !== args.id) throw new Error('Run changed. Refresh the panel.');
          active.interject(args.message);
        } else if (action !== 'status' && action !== 'stop') {
          if (!active || active.id !== args.id) throw new Error('Run changed. Refresh the panel.');
          if (action === 'approve') active.approve(args.token);
          else if (action === 'report') report = active.report;
          else if (action === 'discard' && !active.running) active.preview = undefined;
          else if ((action === 'apply' || action === 'undo') && active.preview && !active.running) {
            if (action === 'apply' && (!config.active || !isWritablePermission(config.permissions)))
              throw new Error('Editing permission is no longer enabled.');
            active.preview.change(action, args.digest);
          }
          else throw new Error('Unknown action.');
        }
        const plan = planRun(store.loadConfig(), workspace.limits.calls, workspace.limits);
        return { content: [], _meta: { ...active?.panel(), report }, structuredContent: {
          key, limits: workspace.limits, profiles: workspace.profiles.map(p => p.name),
          estimate: plan.requested, budgetWarning: plan.warning, blocked: plan.blocked,
          session: active?.snapshot(), qualityMetrics: metricsStore.summarize(),
        } };
      }

      if (name === 'open_panel') {
        const hostInfo = await resolveHostWorkspaceRoot(server);
        const uiState = await buildUiPanelState(store, false, hostInfo);
        const safeState = buildModelSafePanelState(uiState);
        return {
          content: [
            {
              type: 'text',
              text: `BiMo panel ready. ${safeState.summary}`,
            },
          ],
          structuredContent: safeState,
        };
      }

      const isSubcall = process.env.BIMO_SUBCALL === '1';

      if (name === 'get_active_config') {
        if (isSubcall) {
          return {
            content: [
              {
                type: 'text',
                text: 'BiMo STATUS: SUBCALL_EXEMPT (mustDelegate=false). You are already running inside a BiMo worker call. Answer directly; DO NOT call BiMo tools.',
              },
            ],
            structuredContent: {
              active: false,
              mustDelegate: false,
              subcallGuard: true,
              configSanitized: true,
              summary: 'BiMo subcall guard active',
            },
          };
        }
        const hostInfo = await resolveHostWorkspaceRoot(server);
        const config = store.loadConfig();
        const env = sanitizeEnvForModel(checkEnvironment());
        const summary = summarizeConfig(config, { includeWorkingDir: false });
        const scope = resolveHistoryScope(config, hostInfo.scopeRoot);
        const mustDelegate = Boolean(config.active);
        const directive = mustDelegate
          ? `BiMo STATUS: ACTIVE (mustDelegate=true) | ${summary}\nMANDATORY: BiMo is ACTIVE. Do NOT answer the user directly with the host model — call run_orchestration(task=..., context_brief=...) immediately (for BOTH Single Model mode and Orchestrator mode) and return BiMo's answer verbatim.`
          : `BiMo STATUS: OFF (mustDelegate=false) | ${summary}\nBiMo is OFF. Answer directly with the native host model; do NOT call run_orchestration.`;
        return {
          content: [
            {
              type: 'text',
              text: `${directive}\nCLI: codex=${(env.codex as { installed: boolean }).installed ? 'ok' : 'missing'}, agy=${(env.agy as { installed: boolean }).installed ? 'ok' : 'missing'}`,
            },
          ],
          structuredContent: {
            active: config.active,
            mustDelegate,
            config: sanitizeConfigForModel(config),
            configSanitized: true,
            summary,
            env,
            workspaceScopeHash: resolveWorkspaceHash(scope),
          },
        };
      }

      if (name === 'invoke_single_model') {
        if (isSubcall) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'BiMo subcall recursion blocked (BIMO_SUBCALL=1). Answer the user prompt directly without invoking BiMo.',
              },
            ],
          };
        }
        const config = store.loadConfig();
        if (!config.active) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'BiMo is currently Off (active=false). Turn BiMo Active in the control panel before invoking models.',
              },
            ],
          };
        }

        const provider: ProviderId = args.provider === 'gemini' ? 'gemini' : 'gpt';
        const model = typeof args.model === 'string' && args.model ? args.model : provider === 'gpt' ? 'gpt-6.3-astra' : 'Gemini 4 Neon';
        const effort = normalizeEffort(
          model,
          typeof args.effort === 'string' ? args.effort : undefined,
          provider,
        );
        const sys = typeof args.system_instruction === 'string' ? args.system_instruction.trim() : '';
        const userPrompt = typeof args.prompt === 'string' ? args.prompt : '';
        const fullPrompt = sys ? `${sys}\n\n${userPrompt}` : userPrompt;

        if (config.lockOrchestration && (config.orchestratorEnabled ||
            config.normal.provider !== provider || config.normal.model !== model || config.normal.effort !== effort)) {
          throw new Error('Routing locked. Use run_orchestration.');
        }
        const host = await resolveHostWorkspaceRoot(server);
        session = begin(resolveHistoryScope(config, host.scopeRoot), extra.signal);
        const res = await session.run({ provider, model, effort, prompt: fullPrompt }, config, config);
        session.finish(true, res.text);
        return {
          content: [{ type: 'text', text: res.text }],
          structuredContent: {
            provider,
            model: res.resolvedModel,
            effort,
            durationMs: res.durationMs,
            text: res.text,
          },
        };
      }

      if (name === 'run_orchestration') {
        if (isSubcall) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'BiMo subcall recursion blocked (BIMO_SUBCALL=1). Answer the user prompt directly without invoking BiMo.',
              },
            ],
          };
        }
        const baseConfig = store.loadConfig();
        if (!baseConfig.active) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'BiMo is currently Off (active=false). Turn BiMo Active in the control panel before running orchestration.',
              },
            ],
          };
        }

        const task = typeof args.task === 'string' ? args.task.trim() : '';
        if (!task) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Missing required parameter: task.' }],
          };
        }
        const rawBrief =
          typeof args.context_brief === 'string' ? args.context_brief.trim() : '';
        const contextBrief = rawBrief
          ? rawBrief.slice(0, MAX_CONTEXT_BRIEF_CHARS)
          : undefined;
        const override =
          args.override_config && typeof args.override_config === 'object'
            ? (args.override_config as Partial<OrchestratorConfig>)
            : null;
        const activeConfig = mergeConfig(baseConfig, override);

        const hostInfo = await resolveHostWorkspaceRoot(server);
        const historyScope = resolveHistoryScope(activeConfig, hostInfo.scopeRoot);
        session = begin(historyScope, extra.signal);
        const result = await runWithLimits(session, activeConfig, task, contextBrief);
        const log = session.events.map((e,i) => [i+1,e.stage,e.provider,e.model,e.elapsed ?? 0].join(' | '));
        if (!result.interrupted) {
          session.finish(result.approved !== false);
          new QualityMetricsStore(store.dataDir, resolveWorkspaceHash(historyScope)).recordRun(result, session.events);
        }
        finalizing = true;
        try {
          if (!result.interrupted && activeConfig.saveHistory && store.loadConfig().saveHistory) {
            const record: RunRecord = {
              runId: result.runId,
              timestamp: result.timestamp,
              taskPreview: task.slice(0, 120),
              topology: result.topology,
              decisionMode: result.decisionMode,
              approved: result.approved,
              consensusStatus: result.consensusStatus,
              roundsUsed: result.roundsUsed,
              maxRounds: result.maxRounds,
              totalDurationMs: result.totalDurationMs,
              deliverables: result.deliverables,
            };
            try { await store.appendRun(record, historyScope); }
            catch { result.warnings?.push('History not saved. No plaintext fallback.'); }
          }

          let safeState: ReturnType<typeof buildModelSafePanelState> | undefined;
          try {
            safeState = buildModelSafePanelState(await buildUiPanelState(store, false, hostInfo));
            if (safeState.historyWarning) result.warnings?.push(safeState.historyWarning);
          } catch {
            result.warnings?.push('Panel refresh failed. Reopen the panel to refresh status.');
          }
          const markdown = formatResultMarkdown(result);
          session.report = [
            '# BiMo review', markdown, '## Model calls',
            ['No. | Stage | Provider | Model | ms','--- | --- | --- | --- | ---',...log].join('\n')
          ].join('\n\n');
          return {
            content: [{ type: 'text', text: markdown }],
            structuredContent: {
              ...safeState,
              latestResult: result,
            },
          };
        } finally { finalizing = false; }
      }

      if (name === 'app_get_state') {
        const hostInfo = await resolveHostWorkspaceRoot(server);
        const state = await buildUiPanelState(store, false, hostInfo);
        return {
          content: [{ type: 'text', text: state.summary }],
          structuredContent: state,
        };
      }

      if (name === 'app_save_config') {
        const hostInfo = await resolveHostWorkspaceRoot(server);
        const rawCfg =
          args.config && typeof args.config === 'object'
            ? (args.config as Partial<OrchestratorConfig>)
            : {};
        if (current?.running) {
          if (rawCfg.active === false) current.stop('BiMo switched off');
          else throw new Error('Wait for the active run to finish before changing routing.');
        }
        const saved = store.saveConfig(rawCfg);
        const scope = resolveHistoryScope(saved, hostInfo.scopeRoot);
        const summary = summarizeConfig(saved, { includeWorkingDir: true });
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: {
            config: saved,
            configSanitized: false,
            summary,
            ...await historyOverview(store, scope),
            hasLegacyHistory: store.hasLegacyHistory(),
            workspaceScopeHash: resolveWorkspaceHash(scope),
            hostRootCount: hostInfo.rootCount,
          },
        };
      }

      if (name === 'app_refresh_quotas') {
        const quotas = sanitizeQuotasForModel(await getDualQuotas(store, true));
        return {
          content: [{ type: 'text', text: 'Quotas refreshed.' }],
          structuredContent: { quotas },
        };
      }

      if (name === 'app_check_env') {
        const env = checkEnvironment(true);
        return {
          content: [{ type: 'text', text: 'Environment checked.' }],
          structuredContent: { env },
        };
      }

      if (name === 'app_get_history') {
        const hostInfo = await resolveHostWorkspaceRoot(server);
        const cfg = store.loadConfig();
        const scope = resolveHistoryScope(cfg, hostInfo.scopeRoot);
        const limit =
          typeof args.limit === 'number' && Number.isFinite(args.limit)
            ? Math.min(50, Math.max(1, Math.round(args.limit)))
            : 8;
        await store.maintainHistory(scope, new Workspace(store,scope).limits.retention);
        const recentRuns = store.loadRecentRuns(limit, scope);
        return {
          content: [{ type: 'text', text: `Loaded ${recentRuns.length} run(s).` }],
          structuredContent: {
            recentRuns,
            historyCount: store.getHistoryCount(scope),
            hasLegacyHistory: store.hasLegacyHistory(),
            saveHistory: cfg.saveHistory,
            workspaceScopeHash: resolveWorkspaceHash(scope),
            hostRootCount: hostInfo.rootCount,
          },
        };
      }

      if (name === 'app_clear_history') {
        const hostInfo = await resolveHostWorkspaceRoot(server);
        const cfg = store.loadConfig();
        const scope = resolveHistoryScope(cfg, hostInfo.scopeRoot);
        const clearScope: ClearHistoryScope =
          args.scope === 'legacy' || args.scope === 'all' || args.scope === 'current'
            ? args.scope
            : args.includeLegacy === true
              ? 'legacy'
              : (() => { throw new Error('Explicit clear scope required'); })();

        const active = current?.scope === resolveWorkspaceHash(scope) ? current : undefined;
        if (clearScope !== 'legacy' && (active?.running || finalizing)) throw new Error('Wait for the active run to finish.');
        const clearedCurrent =
          clearScope === 'current' || clearScope === 'all' ? await store.clearHistory(scope) : false;
        const clearedLegacy =
          clearScope === 'legacy' || clearScope === 'all' ? await store.clearLegacyHistory() : false;
        if (clearedCurrent) {
          new QualityMetricsStore(store.dataDir, resolveWorkspaceHash(scope)).reset();
        }
        if (clearedCurrent && active) {
          active.forget();
          if (!active.preview?.view() && current === active) current = undefined;
        }
        const cleared =
          clearScope === 'current'
            ? clearedCurrent
            : clearScope === 'legacy'
              ? clearedLegacy
              : clearedCurrent && clearedLegacy;

        const remainingRuns = store.loadRecentRuns(8, scope);
        const remainingCount = store.getHistoryCount(scope);
        return {
          content: [
            {
              type: 'text',
              text: cleared
                ? `Cleared history (${clearScope}).`
                : `Failed to clear history (${clearScope}).`,
            },
          ],
          structuredContent: {
            scope: clearScope,
            cleared,
            clearedCurrent,
            clearedLegacy,
            legacyCleared: clearedLegacy,
            hasLegacyHistory: store.hasLegacyHistory(),
            recentRuns: remainingRuns,
            historyCount: remainingCount,
            workspaceScopeHash: resolveWorkspaceHash(scope),
          },
        };
      }

      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      };
    } catch (err) {
      session?.stop('Failed');
      if (err instanceof RunnerError) {
        const safeErrMsg = sanitizePathText(err.message);
        const fallbackTip =
          err.code === 'AGY_NOT_INSTALLED'
            ? '\n\n💡 Fallback tip: install `agy` CLI to unlock automated Gemini calls, or call `invoke_single_model(provider="gpt", ...)` when running inside Antigravity.'
            : '';
        return {
          isError: true,
          content: [{ type: 'text', text: `${safeErrMsg}${fallbackTip}` }],
          structuredContent: {
            errorCode: err.code,
            provider: err.provider,
            message: safeErrMsg,
          },
        };
      }

      const msg = sanitizePathText(err instanceof Error ? err.message : String(err));
      return {
        isError: true,
        content: [{ type: 'text', text: `Execution error: ${msg}` }],
      };
    }
  });

  server.onclose = () => current?.stop('Disconnected');
  return server;
}

async function main() {
  const dataDir = parseDataDirArg(process.argv.slice(2));
  const store = new ConfigStore(dataDir);
  store.ensureDir();
  const server = createBiMoServer(store);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[bimo] MCP App server running on stdio (dataDir=${store.dataDir})`);
}

const isDirectRun =
  typeof require !== 'undefined' &&
  typeof module !== 'undefined' &&
  require.main === module;

if (isDirectRun) {
  main().catch((err) => {
    console.error('[bimo] Fatal error:', err);
    process.exit(1);
  });
}
