import fs from 'node:fs';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { ConfigStore } from './config-store.js';
import { runOrchestration } from './orchestrator.js';
import { getDualQuotas } from './quota.js';
import { CliModelRunner, RunnerError, checkEnvironment } from './runners.js';
import {
  OrchestrationResult,
  OrchestratorConfig,
  ProviderId,
  RunRecord,
  normalizeConfig,
  normalizeEffort,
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
  if (res.decisionMode === 'supervise') {
    const badge = res.approved ? '✅ 审查通过' : '⚠️ 未通过（已达轮次上限）';
    headerLines.push(`> 监督状态：${badge}${res.reviewerComment ? ` — ${res.reviewerComment}` : ''}`);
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

function mergeConfig(
  base: OrchestratorConfig,
  override?: Partial<OrchestratorConfig> | null,
): OrchestratorConfig {
  if (!override) return base;
  return normalizeConfig({
    ...base,
    ...override,
    normal: { ...base.normal, ...(override.normal ?? {}) },
    decisionModels: {
      gpt: { ...base.decisionModels.gpt, ...(override.decisionModels?.gpt ?? {}) },
      gemini: { ...base.decisionModels.gemini, ...(override.decisionModels?.gemini ?? {}) },
    },
    executionModels: {
      gpt: { ...base.executionModels.gpt, ...(override.executionModels?.gpt ?? {}) },
      gemini: { ...base.executionModels.gemini, ...(override.executionModels?.gemini ?? {}) },
    },
    permissions: { ...base.permissions, ...(override.permissions ?? {}) },
    modelAliases: { ...base.modelAliases, ...(override.modelAliases ?? {}) },
  });
}

async function buildPanelState(store: ConfigStore, forceQuotas = false) {
  const config = store.loadConfig();
  const env = checkEnvironment();
  const quotas = await getDualQuotas(store, forceQuotas);
  const recentRuns = store.loadRecentRuns(8);
  return {
    config,
    summary: summarizeConfig(config),
    quotas,
    env,
    recentRuns,
    dataDir: store.dataDir,
  };
}

export function createBiMoServer(store: ConfigStore) {
  const runner = new CliModelRunner();

  const server = new Server(
    {
      name: 'bimo',
      version: '1.1.1',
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
          name: 'open_panel',
          title: 'BiMo',
          description:
            '打开 BiMo 控制台（配置 GPT Astra/Sol/Terra/Luna 与 Gemini Neon/Carbon/Hydrogen 的全档位、常态/Orchestrator 协作/对比/监督模式、模型权限以及两份订阅的 5 小时及周额度）。',
          inputSchema: {
            type: 'object',
            properties: {},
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
            '按照当前 BiMo 控制台配置与模型权限执行单模型或双模型 Orchestrator 调度（支持协作/对比/监督及 2→1、1→2、2→2 执行分工），仅传递精炼摘要与任务，不传输冗长历史。',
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
        },
        {
          name: 'get_active_config',
          description: '读取当前激活的 BiMo 路由配置、权限设置摘要及本地 codex / agy CLI 环境状态。',
          inputSchema: {
            type: 'object',
            properties: {},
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
        },
        {
          name: 'app_get_state',
          description: 'UI 面板内部拉取当前配置、双订阅额度、环境检测与最近运行记录。',
          inputSchema: { type: 'object', properties: {} },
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
          _meta: {
            ui: { visibility: ['app'] },
            'openai/widgetAccessible': true,
          },
        },
        {
          name: 'app_check_env',
          description: 'UI 面板内部重新检测本机 codex 与 agy CLI 安装状态。',
          inputSchema: { type: 'object', properties: {} },
          _meta: {
            ui: { visibility: ['app'] },
            'openai/widgetAccessible': true,
          },
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    try {
      if (name === 'open_panel') {
        const state = await buildPanelState(store, false);
        return {
          content: [
            {
              type: 'text',
              text: `BiMo panel ready. ${state.summary}`,
            },
          ],
          structuredContent: state,
        };
      }

      if (name === 'get_active_config') {
        const config = store.loadConfig();
        const env = checkEnvironment();
        const summary = summarizeConfig(config);
        return {
          content: [
            {
              type: 'text',
              text: `${summary}\nCLI: codex=${env.codex.installed ? 'ok' : 'missing'}, agy=${env.agy.installed ? 'ok' : 'missing'}`,
            },
          ],
          structuredContent: { config, summary, env },
        };
      }

      if (name === 'invoke_single_model') {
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

        const config = store.loadConfig();
        const res = await runner.run({ provider, model, effort, prompt: fullPrompt }, config);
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
        const task = typeof args.task === 'string' ? args.task.trim() : '';
        if (!task) {
          return {
            isError: true,
            content: [{ type: 'text', text: '缺少必填参数 task。' }],
          };
        }
        const contextBrief =
          typeof args.context_brief === 'string' ? args.context_brief.trim() : undefined;
        const baseConfig = store.loadConfig();
        const override =
          args.override_config && typeof args.override_config === 'object'
            ? (args.override_config as Partial<OrchestratorConfig>)
            : null;
        const activeConfig = mergeConfig(baseConfig, override);

        const result = await runOrchestration({
          task,
          contextBrief,
          config: activeConfig,
          runner,
        });

        const record: RunRecord = {
          runId: result.runId,
          timestamp: result.timestamp,
          taskPreview: task.slice(0, 120),
          topology: result.topology,
          decisionMode: result.decisionMode,
          approved: result.approved,
          totalDurationMs: result.totalDurationMs,
          deliverables: result.deliverables,
        };
        store.appendRun(record);

        const state = await buildPanelState(store, false);
        return {
          content: [{ type: 'text', text: formatResultMarkdown(result) }],
          structuredContent: {
            ...state,
            latestResult: result,
          },
        };
      }

      if (name === 'app_get_state') {
        const state = await buildPanelState(store, false);
        return {
          content: [{ type: 'text', text: state.summary }],
          structuredContent: state,
        };
      }

      if (name === 'app_save_config') {
        const rawCfg =
          args.config && typeof args.config === 'object'
            ? (args.config as Partial<OrchestratorConfig>)
            : {};
        const saved = store.saveConfig(rawCfg);
        const summary = summarizeConfig(saved);
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: { config: saved, summary },
        };
      }

      if (name === 'app_refresh_quotas') {
        const quotas = await getDualQuotas(store, true);
        return {
          content: [{ type: 'text', text: 'Quotas refreshed.' }],
          structuredContent: { quotas },
        };
      }

      if (name === 'app_check_env') {
        const env = checkEnvironment();
        return {
          content: [{ type: 'text', text: 'Environment checked.' }],
          structuredContent: { env },
        };
      }

      return {
        isError: true,
        content: [{ type: 'text', text: `未知工具: ${name}` }],
      };
    } catch (err) {
      if (err instanceof RunnerError) {
        const fallbackTip =
          err.code === 'AGY_NOT_INSTALLED'
            ? '\n\n💡 **降级建议**：由于尚未安装 `agy` CLI，若当前运行在 Antigravity 内，宿主 Gemini 模型可先用 `invoke_single_model(provider="gpt", ...)` 调用 GPT 侧，再由宿主 Gemini 本身完成对等协作/对比/监督；或安装 `agy` CLI 解锁全自动双向调用与 Gemini 额度显示。'
            : '';
        return {
          isError: true,
          content: [{ type: 'text', text: `${err.message}${fallbackTip}` }],
          structuredContent: {
            errorCode: err.code,
            provider: err.provider,
            message: err.message,
          },
        };
      }

      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: 'text', text: `执行出错: ${msg}` }],
      };
    }
  });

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
