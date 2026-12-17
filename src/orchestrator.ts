import { ModelRunner } from './runners.js';
import {
  ConsensusStatus,
  DeliverableItem,
  ExecutionStepTrace,
  OrchestrationResult,
  OrchestratorConfig,
  ProviderId,
  SlotConfig,
  getActiveDecisionSlots,
  getActiveExecutionSlots,
  getModelSpec,
  getTopologyTag,
  isWritablePermission,
  withReadOnlyPermissions,
} from './types.js';

export interface OrchestrateInput {
  task: string;
  contextBrief?: string;
  config: OrchestratorConfig;
  runner: ModelRunner;
}

interface DecisionCard {
  stance: string;
  plan: string[];
  risks: string[];
  gptSubtasks: string[];
  geminiSubtasks: string[];
  finalAnswer?: string;
}

export interface CollaborateRound2 {
  valid: boolean;
  agreed: boolean;
  edits: string[];
  mergedPlan: string[];
  gptSubtasks: string[];
  geminiSubtasks: string[];
  finalAnswer?: string;
}

export interface ReviewVerdict {
  verdict: 'PASS' | 'REVISE' | 'INVALID';
  issues: string[];
  fixes: string[];
  finalSummary?: string;
}

function makeRunId(): string {
  return `run_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

function providerName(provider: ProviderId): string {
  return provider === 'gpt' ? 'GPT' : 'Gemini';
}

function modelLabel(provider: ProviderId, model: string): string {
  return getModelSpec(model, provider).label;
}

function extractJsonObject<T>(raw: string): T | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) {
    return null;
  }
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as T;
  } catch {
    return null;
  }
}

function toStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val
    .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
    .filter((s) => s.length > 0);
}

function parseDecisionCard(raw: string): DecisionCard {
  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (!obj) {
    const compact = raw.trim().slice(0, 600);
    return {
      stance: compact.slice(0, 180),
      plan: [compact],
      risks: [],
      gptSubtasks: [],
      geminiSubtasks: [],
      finalAnswer: raw.trim(),
    };
  }
  return {
    stance: typeof obj.stance === 'string' ? obj.stance.trim() : typeof obj.summary === 'string' ? obj.summary.trim() : '',
    plan: toStringArray(obj.plan ?? obj.mergedPlan),
    risks: toStringArray(obj.risks),
    gptSubtasks: toStringArray(obj.gptSubtasks),
    geminiSubtasks: toStringArray(obj.geminiSubtasks),
    finalAnswer:
      typeof obj.finalAnswer === 'string'
        ? obj.finalAnswer.trim()
        : typeof obj.directAnswer === 'string'
          ? obj.directAnswer.trim()
          : undefined,
  };
}

export function parseCollaborateRound2(raw: string): CollaborateRound2 {
  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (!obj || typeof obj.agreed !== 'boolean') {
    return {
      valid: false,
      agreed: false,
      edits: ['Collaborator output missing valid JSON object or boolean "agreed" field'],
      mergedPlan: raw.trim() ? [raw.trim().slice(0, 600)] : [],
      gptSubtasks: [],
      geminiSubtasks: [],
      finalAnswer: undefined,
    };
  }
  return {
    valid: true,
    agreed: obj.agreed === true,
    edits: toStringArray(obj.edits),
    mergedPlan: toStringArray(obj.mergedPlan ?? obj.plan),
    gptSubtasks: toStringArray(obj.gptSubtasks),
    geminiSubtasks: toStringArray(obj.geminiSubtasks),
    finalAnswer: typeof obj.finalAnswer === 'string' ? obj.finalAnswer.trim() : undefined,
  };
}

function isStringArrayStrict(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((item) => typeof item === 'string');
}

export function parseReviewVerdict(raw: string): ReviewVerdict {
  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (!obj) {
    return {
      verdict: 'INVALID',
      issues: ['Reviewer response missing valid JSON object'],
      fixes: ['Output strict JSON with "verdict": "PASS" | "REVISE" and "issues": string[]'],
      finalSummary: undefined,
    };
  }
  const verdictRaw = typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : '';
  if (!isStringArrayStrict(obj.issues)) {
    return {
      verdict: 'INVALID',
      issues: ['Reviewer JSON missing required string array field "issues"'],
      fixes: ['Include "issues": [] (array of strings)'],
      finalSummary: undefined,
    };
  }
  if (obj.fixes !== undefined && !isStringArrayStrict(obj.fixes)) {
    return {
      verdict: 'INVALID',
      issues: ['Reviewer JSON "fixes" field must be an array of strings'],
      fixes: ['Return "fixes" as an array of strings'],
      finalSummary: undefined,
    };
  }
  const issues = obj.issues.map((s) => s.trim()).filter((s) => s.length > 0);
  const fixes = obj.fixes ? obj.fixes.map((s) => s.trim()).filter((s) => s.length > 0) : [];
  const finalSummary =
    typeof obj.finalSummary === 'string' ? obj.finalSummary.trim() : undefined;

  if (verdictRaw === 'PASS') {
    if (issues.length > 0) {
      return {
        verdict: 'REVISE',
        issues,
        fixes: fixes.length > 0 ? fixes : issues,
        finalSummary,
      };
    }
    return {
      verdict: 'PASS',
      issues: [],
      fixes,
      finalSummary,
    };
  }

  if (verdictRaw === 'REVISE') {
    return {
      verdict: 'REVISE',
      issues: issues.length > 0 ? issues : ['Reviewer requested revision'],
      fixes,
      finalSummary,
    };
  }

  return {
    verdict: 'INVALID',
    issues: [`Unrecognized reviewer verdict: ${verdictRaw || '(empty)'}`],
    fixes: fixes.length > 0 ? fixes : ['Return strict JSON with "verdict": "PASS" or "REVISE"'],
    finalSummary,
  };
}

function buildCompactTaskBlock(task: string, contextBrief?: string): string {
  const brief = contextBrief?.trim();
  if (!brief) {
    return `任务：\n${task.trim()}`;
  }
  return `背景摘要（已压缩）：\n${brief}\n\n任务：\n${task.trim()}`;
}

function formatPlanText(card: DecisionCard): string {
  const lines: string[] = [];
  if (card.stance) lines.push(`核心结论：${card.stance}`);
  if (card.plan.length > 0) {
    lines.push('执行要点：\n' + card.plan.map((p, i) => `${i + 1}. ${p}`).join('\n'));
  }
  if (card.risks.length > 0) {
    lines.push('注意边界：' + card.risks.join('；'));
  }
  if (card.finalAnswer && card.plan.length === 0) {
    lines.push(card.finalAnswer);
  }
  return lines.join('\n\n').trim() || card.finalAnswer || card.stance;
}

function splitSubtasks(
  card: DecisionCard,
  task: string,
): { gptTask: string; geminiTask: string } {
  const planLines = card.plan.length > 0 ? card.plan.join('\n- ') : card.stance || task;
  const gptItems =
    card.gptSubtasks.length > 0
      ? card.gptSubtasks
      : ['负责逻辑严谨性核查、边界条件校验与结构化关键段落输出'];
  const geminiItems =
    card.geminiSubtasks.length > 0
      ? card.geminiSubtasks
      : ['负责整体内容整合、表达润色与易读性组织'];

  return {
    gptTask: `总任务：${task}\n既定规划：\n- ${planLines}\n\n你（GPT 执行节点）的子任务：\n- ${gptItems.join('\n- ')}\n请直接输出高质量成品，保持精炼。`,
    geminiTask: `总任务：${task}\n既定规划：\n- ${planLines}\n\n你（Gemini 执行节点）的子任务：\n- ${geminiItems.join('\n- ')}\n请直接输出高质量成品，保持精炼。`,
  };
}

export async function runOrchestration(input: OrchestrateInput): Promise<OrchestrationResult> {
  const startedAt = Date.now();
  const { task, contextBrief, config, runner } = input;
  const ceilingConfig = config;
  const readOnlyConfig = withReadOnlyPermissions(config);
  const runId = makeRunId();
  const steps: ExecutionStepTrace[] = [];
  const compactTask = buildCompactTaskBlock(task, contextBrief);

  // Branch 1: Normal single-model mode
  if (!config.orchestratorEnabled) {
    const { provider, model, effort } = config.normal;
    const res = await runner.run(
      {
        provider,
        model,
        effort,
        prompt: compactTask,
      },
      ceilingConfig,
      ceilingConfig,
    );
    steps.push({
      stage: 'normal',
      provider,
      model,
      effort,
      role: '单模型直答',
      round: 1,
      durationMs: res.durationMs,
      summary: res.text.slice(0, 120),
    });

    return {
      runId,
      timestamp: Date.now(),
      topology: getTopologyTag(config),
      orchestratorEnabled: false,
      decisionMode: 'single',
      executionStrategy: 'single',
      approved: null,
      deliverables: [
        {
          id: `${provider}_normal`,
          title: modelLabel(provider, model),
          providerLabel: providerName(provider),
          model,
          effort,
          content: res.text,
        },
      ],
      steps,
      totalDurationMs: Date.now() - startedAt,
    };
  }

  // Branch 2: Orchestrator mode
  const activeDecisions = getActiveDecisionSlots(config);
  const activeExecutors = getActiveExecutionSlots(config);
  const hasExecutors = activeExecutors.length > 0;
  const topology = getTopologyTag(config);

  const runExecutorStage = async (
    approvedCards: Array<{ sourceTitle: string; card: DecisionCard }>,
  ): Promise<DeliverableItem[]> => {
    // 0 executors -> return decision results directly
    if (activeExecutors.length === 0) {
      return approvedCards.map((item, idx) => ({
        id: `decision_${idx}`,
        title: item.sourceTitle,
        providerLabel: item.sourceTitle,
        model: 'decision-direct',
        effort: '-',
        content: item.card.finalAnswer || formatPlanText(item.card),
      }));
    }

    // 1 executor enabled
    if (activeExecutors.length === 1) {
      const exec = activeExecutors[0];
      const execLabel = modelLabel(exec.provider, exec.slot.model);
      const runSingleExec = async (item: { sourceTitle: string; card: DecisionCard }, idx: number) => {
        const planText = formatPlanText(item.card);
        const prompt = `${compactTask}\n\n已批准的决策规划（来自 ${item.sourceTitle}）：\n${planText}\n\n请按上述规划直接完成最终交付内容，语言自然严谨。`;
        const res = await runner.run(
          {
            provider: exec.provider,
            model: exec.slot.model,
            effort: exec.slot.effort,
            prompt,
          },
          ceilingConfig,
          ceilingConfig,
        );
        steps.push({
          stage: 'execution',
          provider: exec.provider,
          model: exec.slot.model,
          effort: exec.slot.effort,
          role: `执行者 (${item.sourceTitle})`,
          round: 1,
          durationMs: res.durationMs,
          summary: res.text.slice(0, 120),
        });
        return {
          id: `exec_${exec.provider}_${idx}`,
          title:
            approvedCards.length > 1
              ? `${execLabel} · 执行「${item.sourceTitle}」方案`
              : `${execLabel} 交付成果`,
          providerLabel: providerName(exec.provider),
          model: exec.slot.model,
          effort: exec.slot.effort,
          content: res.text,
        };
      };

      if (approvedCards.length > 1 && isWritablePermission(ceilingConfig.permissions)) {
        const outputs: DeliverableItem[] = [];
        for (let idx = 0; idx < approvedCards.length; idx++) {
          outputs.push(await runSingleExec(approvedCards[idx], idx));
        }
        return outputs;
      }
      return Promise.all(approvedCards.map((item, idx) => runSingleExec(item, idx)));
    }

    // 2 executors enabled (GPT + Gemini)
    const gptExec = activeExecutors.find((e) => e.provider === 'gpt')!;
    const geminiExec = activeExecutors.find((e) => e.provider === 'gemini')!;
    const gptLabel = modelLabel('gpt', gptExec.slot.model);
    const geminiLabel = modelLabel('gemini', geminiExec.slot.model);
    const writableWorkspace = isWritablePermission(ceilingConfig.permissions);

    if (config.executionStrategy === 'compare') {
      // Two competing executors on a single workspace must stay read-only to prevent file races.
      const compareExecConfig = writableWorkspace ? readOnlyConfig : ceilingConfig;
      const results: DeliverableItem[] = [];
      for (let i = 0; i < approvedCards.length; i++) {
        const item = approvedCards[i];
        const planText = formatPlanText(item.card);
        const prompt = `${compactTask}\n\n既定决策方案：\n${planText}\n\n请独立完成最终高质量交付内容。`;

        const [gptRes, geminiRes] = await Promise.all([
          runner.run(
            { provider: 'gpt', model: gptExec.slot.model, effort: gptExec.slot.effort, prompt },
            compareExecConfig,
            ceilingConfig,
          ),
          runner.run(
            {
              provider: 'gemini',
              model: geminiExec.slot.model,
              effort: geminiExec.slot.effort,
              prompt,
            },
            compareExecConfig,
            ceilingConfig,
          ),
        ]);

        steps.push(
          {
            stage: 'execution',
            provider: 'gpt',
            model: gptExec.slot.model,
            effort: gptExec.slot.effort,
            role: '双执行对比 · GPT',
            round: 1,
            durationMs: gptRes.durationMs,
            summary: gptRes.text.slice(0, 100),
          },
          {
            stage: 'execution',
            provider: 'gemini',
            model: geminiExec.slot.model,
            effort: geminiExec.slot.effort,
            role: '双执行对比 · Gemini',
            round: 1,
            durationMs: geminiRes.durationMs,
            summary: geminiRes.text.slice(0, 100),
          },
        );

        const suffix = approvedCards.length > 1 ? `（基于 ${item.sourceTitle}）` : '';
        results.push(
          {
            id: `exec_cmp_gpt_${i}`,
            title: `${gptLabel}${suffix}`,
            providerLabel: 'GPT',
            model: gptExec.slot.model,
            effort: gptExec.slot.effort,
            content: gptRes.text,
          },
          {
            id: `exec_cmp_gemini_${i}`,
            title: `${geminiLabel}${suffix}`,
            providerLabel: 'Gemini',
            model: geminiExec.slot.model,
            effort: geminiExec.slot.effort,
            content: geminiRes.text,
          },
        );
      }
      return results;
    }

    // Strategy: 'split' (serialize when workspace is writable to prevent concurrent file write collisions)
    const runSplitItem = async (
      item: { sourceTitle: string; card: DecisionCard },
      idx: number,
    ): Promise<DeliverableItem> => {
      const { gptTask, geminiTask } = splitSubtasks(item.card, task);
      let gptRes;
      let geminiRes;
      if (writableWorkspace) {
        gptRes = await runner.run(
          {
            provider: 'gpt',
            model: gptExec.slot.model,
            effort: gptExec.slot.effort,
            prompt: gptTask,
          },
          ceilingConfig,
          ceilingConfig,
        );
        geminiRes = await runner.run(
          {
            provider: 'gemini',
            model: geminiExec.slot.model,
            effort: geminiExec.slot.effort,
            prompt: geminiTask,
          },
          ceilingConfig,
          ceilingConfig,
        );
      } else {
        [gptRes, geminiRes] = await Promise.all([
          runner.run(
            {
              provider: 'gpt',
              model: gptExec.slot.model,
              effort: gptExec.slot.effort,
              prompt: gptTask,
            },
            ceilingConfig,
            ceilingConfig,
          ),
          runner.run(
            {
              provider: 'gemini',
              model: geminiExec.slot.model,
              effort: geminiExec.slot.effort,
              prompt: geminiTask,
            },
            ceilingConfig,
            ceilingConfig,
          ),
        ]);
      }

      steps.push(
        {
          stage: 'execution',
          provider: 'gpt',
          model: gptExec.slot.model,
          effort: gptExec.slot.effort,
          role: '智能拆单 · 逻辑/核查分支',
          round: 1,
          durationMs: gptRes.durationMs,
          summary: gptRes.text.slice(0, 100),
        },
        {
          stage: 'execution',
          provider: 'gemini',
          model: geminiExec.slot.model,
          effort: geminiExec.slot.effort,
          role: '智能拆单 · 整合/表达分支',
          round: 1,
          durationMs: geminiRes.durationMs,
          summary: geminiRes.text.slice(0, 100),
        },
      );

      const combined = [
        `### 1. ${gptLabel}（严谨逻辑与核心子任务）\n${gptRes.text}`,
        `### 2. ${geminiLabel}（综合整合与表达子任务）\n${geminiRes.text}`,
      ].join('\n\n---\n\n');

      return {
        id: `exec_split_${idx}`,
        title:
          approvedCards.length > 1
            ? `双执行拆单成果（${item.sourceTitle}）`
            : `双执行拆单成果（${gptLabel} + ${geminiLabel}）`,
        providerLabel: 'GPT + Gemini',
        model: `${gptExec.slot.model} + ${geminiExec.slot.model}`,
        effort: `${gptExec.slot.effort}/${geminiExec.slot.effort}`,
        content: combined,
      };
    };

    if (writableWorkspace) {
      const splitOutputs: DeliverableItem[] = [];
      for (let idx = 0; idx < approvedCards.length; idx++) {
        splitOutputs.push(await runSplitItem(approvedCards[idx], idx));
      }
      return splitOutputs;
    }
    return Promise.all(approvedCards.map((item, idx) => runSplitItem(item, idx)));
  };

  // Single decision model enabled
  if (activeDecisions.length === 1) {
    const sole = activeDecisions[0];
    const soleLabel = modelLabel(sole.provider, sole.slot.model);

    if (!hasExecutors) {
      const res = await runner.run(
        {
          provider: sole.provider,
          model: sole.slot.model,
          effort: sole.slot.effort,
          prompt: compactTask,
        },
        ceilingConfig,
        ceilingConfig,
      );
      steps.push({
        stage: 'decision',
        provider: sole.provider,
        model: sole.slot.model,
        effort: sole.slot.effort,
        role: '单决策直答',
        round: 1,
        durationMs: res.durationMs,
        summary: res.text.slice(0, 120),
      });
      return {
        runId,
        timestamp: Date.now(),
        topology,
        orchestratorEnabled: true,
        decisionMode: 'single',
        executionStrategy: 'none',
        approved: null,
        deliverables: [
          {
            id: `sole_${sole.provider}`,
            title: soleLabel,
            providerLabel: providerName(sole.provider),
            model: sole.slot.model,
            effort: sole.slot.effort,
            content: res.text,
          },
        ],
        steps,
        totalDurationMs: Date.now() - startedAt,
      };
    }

    const planPrompt = `${compactTask}

请作为决策规划者，输出严格 JSON（不要输出多余废话），将规划压缩在 220 字以内，并把适合执行层的子任务拆给 GPT 和 Gemini：
{"stance":"一句话核心思路","plan":["步骤1","步骤2"],"risks":["边界/风险"],"gptSubtasks":["适合严谨逻辑/校验的子任务"],"geminiSubtasks":["适合整合/表达的子任务"]}`;

    const decRes = await runner.run(
      {
        provider: sole.provider,
        model: sole.slot.model,
        effort: sole.slot.effort,
        prompt: planPrompt,
      },
      readOnlyConfig,
      ceilingConfig,
    );
    const card = parseDecisionCard(decRes.text);
    steps.push({
      stage: 'decision',
      provider: sole.provider,
      model: sole.slot.model,
      effort: sole.slot.effort,
      role: '单决策规划',
      round: 1,
      durationMs: decRes.durationMs,
      summary: card.stance || decRes.text.slice(0, 100),
    });

    const deliverables = await runExecutorStage([{ sourceTitle: soleLabel, card }]);
    return {
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'single',
      executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
      approved: null,
      deliverables,
      steps,
      totalDurationMs: Date.now() - startedAt,
    };
  }

  // 2 decision models enabled
  const first = activeDecisions[0];
  const second = activeDecisions[1];
  const firstLabel = modelLabel(first.provider, first.slot.model);
  const secondLabel = modelLabel(second.provider, second.slot.model);

  // Mode A: COMPARE (严格隔离，零交流，输出两份)
  if (config.decisionMode === 'compare') {
    const isolatedPrompt = hasExecutors
      ? `${compactTask}\n\n请独立提出你的完整执行方案（压缩在 240 字内），输出 JSON：\n{"stance":"核心思路","plan":["要点1","要点2"],"risks":["注意点"],"gptSubtasks":["子任务"],"geminiSubtasks":["子任务"]}`
      : `${compactTask}\n\n请独立给出你的完整高质量回答。`;

    const [resA, resB] = await Promise.all([
      runner.run(
        {
          provider: first.provider,
          model: first.slot.model,
          effort: first.slot.effort,
          prompt: isolatedPrompt,
        },
        readOnlyConfig,
        ceilingConfig,
      ),
      runner.run(
        {
          provider: second.provider,
          model: second.slot.model,
          effort: second.slot.effort,
          prompt: isolatedPrompt,
        },
        readOnlyConfig,
        ceilingConfig,
      ),
    ]);

    steps.push(
      {
        stage: 'decision',
        provider: first.provider,
        model: first.slot.model,
        effort: first.slot.effort,
        role: '对比决策 #1',
        round: 1,
        durationMs: resA.durationMs,
        summary: resA.text.slice(0, 100),
      },
      {
        stage: 'decision',
        provider: second.provider,
        model: second.slot.model,
        effort: second.slot.effort,
        role: '对比决策 #2',
        round: 1,
        durationMs: resB.durationMs,
        summary: resB.text.slice(0, 100),
      },
    );

    if (!hasExecutors) {
      return {
        runId,
        timestamp: Date.now(),
        topology,
        orchestratorEnabled: true,
        decisionMode: 'compare',
        executionStrategy: 'none',
        approved: null,
        deliverables: [
          {
            id: `cmp_${first.provider}`,
            title: firstLabel,
            providerLabel: providerName(first.provider),
            model: first.slot.model,
            effort: first.slot.effort,
            content: resA.text,
          },
          {
            id: `cmp_${second.provider}`,
            title: secondLabel,
            providerLabel: providerName(second.provider),
            model: second.slot.model,
            effort: second.slot.effort,
            content: resB.text,
          },
        ],
        steps,
        totalDurationMs: Date.now() - startedAt,
      };
    }

    const cardA = parseDecisionCard(resA.text);
    const cardB = parseDecisionCard(resB.text);
    const deliverables = await runExecutorStage([
      { sourceTitle: firstLabel, card: cardA },
      { sourceTitle: secondLabel, card: cardB },
    ]);

    return {
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'compare',
      executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
      approved: null,
      deliverables,
      steps,
      totalDurationMs: Date.now() - startedAt,
    };
  }

  // Mode B: COLLABORATE (简短卡片互通，不传全量上下文，收敛一份共识成果)
  if (config.decisionMode === 'collaborate') {
    const r1Prompt = `${compactTask}

请用极简 JSON 卡片输出你的核心方案（总长度 ≤ 220 字，避免废话）：
{"stance":"核心判断","plan":["要点1","要点2"],"risks":["关键风险"],"gptSubtasks":["适合GPT执行的拆单"],"geminiSubtasks":["适合Gemini执行的拆单"]${hasExecutors ? '' : ',"finalAnswer":"若直接交付的精炼初稿"'}}`;

    const [r1A, r1B] = await Promise.all([
      runner.run(
        { provider: first.provider, model: first.slot.model, effort: first.slot.effort, prompt: r1Prompt },
        readOnlyConfig,
        ceilingConfig,
      ),
      runner.run(
        { provider: second.provider, model: second.slot.model, effort: second.slot.effort, prompt: r1Prompt },
        readOnlyConfig,
        ceilingConfig,
      ),
    ]);

    const cardA = parseDecisionCard(r1A.text);
    const cardB = parseDecisionCard(r1B.text);
    steps.push(
      {
        stage: 'decision',
        provider: first.provider,
        model: first.slot.model,
        effort: first.slot.effort,
        role: '协作首轮 #1',
        round: 1,
        durationMs: r1A.durationMs,
        summary: cardA.stance || r1A.text.slice(0, 100),
      },
      {
        stage: 'decision',
        provider: second.provider,
        model: second.slot.model,
        effort: second.slot.effort,
        role: '协作首轮 #2',
        round: 1,
        durationMs: r1B.durationMs,
        summary: cardB.stance || r1B.text.slice(0, 100),
      },
    );

    if (config.maxRounds < 2) {
      return {
        runId,
        timestamp: Date.now(),
        topology,
        orchestratorEnabled: true,
        decisionMode: 'collaborate',
        executionStrategy: hasExecutors
          ? activeExecutors.length >= 2
            ? config.executionStrategy
            : 'single'
          : 'none',
        approved: false,
        consensusStatus: 'DISAGREEMENT',
        deliverables: [
          {
            id: 'collab_no_consensus',
            title: `未达成双模型共识（仅 1 轮 · ${firstLabel} × ${secondLabel}）`,
            providerLabel: `${providerName(first.provider)} × ${providerName(second.provider)}`,
            model: `${first.slot.model} × ${second.slot.model}`,
            effort: `${first.slot.effort}/${second.slot.effort}`,
            content: [
              '> ⚠️ `maxRounds = 1` 仅完成了独立首轮提案，未进行第 2 轮互认确认（`agreed: true`），已阻断自动执行。请将轮次设为 2 或 3 以允许协作收敛。',
              `### 1. ${firstLabel} 提案\n${cardA.finalAnswer || formatPlanText(cardA)}`,
              `### 2. ${secondLabel} 提案\n${cardB.finalAnswer || formatPlanText(cardB)}`,
            ].join('\n\n---\n\n'),
          },
        ],
        steps,
        totalDurationMs: Date.now() - startedAt,
      };
    }

    let consensusCard: DecisionCard = cardA;
    let consensusStatus: ConsensusStatus = 'DISAGREEMENT';
    let consensusApproved = false;

    const makeR2Prompt = (selfCard: DecisionCard, peerName: string, peerCard: DecisionCard) =>
      `${compactTask}

你的初版卡片：${JSON.stringify({ stance: selfCard.stance, plan: selfCard.plan, risks: selfCard.risks })}
同伴（${peerName}）的简短卡片：${JSON.stringify({ stance: peerCard.stance, plan: peerCard.plan, risks: peerCard.risks })}

请只针对差异点做最简短的融合，输出双方可认可的共识 JSON（不要复述背景）：
{"agreed":true,"edits":["吸纳/修正点"],"mergedPlan":["最终步骤1","最终步骤2"],"gptSubtasks":["GPT子任务"],"geminiSubtasks":["Gemini子任务"]${hasExecutors ? '' : ',"finalAnswer":"融合后的完整最终回答"'}}`;

    const [r2A, r2B] = await Promise.all([
      runner.run(
        {
          provider: first.provider,
          model: first.slot.model,
          effort: first.slot.effort,
          prompt: makeR2Prompt(cardA, secondLabel, cardB),
        },
        readOnlyConfig,
        ceilingConfig,
      ),
      runner.run(
        {
          provider: second.provider,
          model: second.slot.model,
          effort: second.slot.effort,
          prompt: makeR2Prompt(cardB, firstLabel, cardA),
        },
        readOnlyConfig,
        ceilingConfig,
      ),
    ]);

    const parsedR2A = parseCollaborateRound2(r2A.text);
    const parsedR2B = parseCollaborateRound2(r2B.text);
    steps.push(
      {
        stage: 'decision',
        provider: first.provider,
        model: first.slot.model,
        effort: first.slot.effort,
        role: '协作融合 #1',
        round: 2,
        durationMs: r2A.durationMs,
        summary: `valid=${parsedR2A.valid}, agreed=${parsedR2A.agreed}`,
      },
      {
        stage: 'decision',
        provider: second.provider,
        model: second.slot.model,
        effort: second.slot.effort,
        role: '协作融合 #2',
        round: 2,
        durationMs: r2B.durationMs,
        summary: `valid=${parsedR2B.valid}, agreed=${parsedR2B.agreed}`,
      },
    );

    if (parsedR2A.valid && parsedR2B.valid && parsedR2A.agreed && parsedR2B.agreed) {
      consensusStatus = 'CONSENSUS';
      consensusApproved = true;
      consensusCard = {
        stance: cardA.stance || cardB.stance,
        plan: parsedR2A.mergedPlan.length > 0 ? parsedR2A.mergedPlan : parsedR2B.mergedPlan,
        risks: [...new Set([...cardA.risks, ...cardB.risks])].slice(0, 4),
        gptSubtasks: parsedR2A.gptSubtasks.length > 0 ? parsedR2A.gptSubtasks : parsedR2B.gptSubtasks,
        geminiSubtasks:
          parsedR2B.geminiSubtasks.length > 0 ? parsedR2B.geminiSubtasks : parsedR2A.geminiSubtasks,
        finalAnswer: parsedR2A.finalAnswer || parsedR2B.finalAnswer,
      };
    } else if (config.maxRounds < 3) {
      const round2Invalid = !parsedR2A.valid || !parsedR2B.valid;
      const failStatus: ConsensusStatus = round2Invalid ? 'INVALID' : 'DISAGREEMENT';
      return {
        runId,
        timestamp: Date.now(),
        topology,
        orchestratorEnabled: true,
        decisionMode: 'collaborate',
        executionStrategy: hasExecutors
          ? activeExecutors.length >= 2
            ? config.executionStrategy
            : 'single'
          : 'none',
        approved: false,
        consensusStatus: failStatus,
        deliverables: [
          {
            id: 'collab_no_consensus',
            title: round2Invalid
              ? `协作第 2 轮返回无效 JSON（未达成共识 · ${firstLabel} × ${secondLabel}）`
              : `双模型存在分歧，未达成共识（${firstLabel} × ${secondLabel}）`,
            providerLabel: `${providerName(first.provider)} × ${providerName(second.provider)}`,
            model: `${first.slot.model} × ${second.slot.model}`,
            effort: `${first.slot.effort}/${second.slot.effort}`,
            content: [
              `> ⚠️ 状态：\`${failStatus}\`（#1 agreed=${parsedR2A.agreed}, valid=${parsedR2A.valid}; #2 agreed=${parsedR2B.agreed}, valid=${parsedR2B.valid}）。未达成双模型 \`agreed: true\` 共识，已阻止自动进入执行层。`,
              `### 1. ${firstLabel} 立场与意见\n${parsedR2A.edits.join('\n') || formatPlanText(cardA)}`,
              `### 2. ${secondLabel} 立场与意见\n${parsedR2B.edits.join('\n') || formatPlanText(cardB)}`,
            ].join('\n\n---\n\n'),
          },
        ],
        steps,
        totalDurationMs: Date.now() - startedAt,
      };
    } else {
      const tieBreakPrompt = `${compactTask}

双方第2轮融合仍存在分歧：
- ${firstLabel}: ${JSON.stringify(parsedR2A)}
- ${secondLabel}: ${JSON.stringify(parsedR2B)}

请做终局仲裁定稿，输出严格 JSON：
{"stance":"仲裁方案","plan":["步骤"],"risks":["边界"],"gptSubtasks":["GPT子任务"],"geminiSubtasks":["Gemini子任务"]${hasExecutors ? '' : ',"finalAnswer":"仲裁后的完整交付"'}}`;
      const r3 = await runner.run(
        {
          provider: first.provider,
          model: first.slot.model,
          effort: first.slot.effort,
          prompt: tieBreakPrompt,
        },
        readOnlyConfig,
        ceilingConfig,
      );
      const r3Obj = extractJsonObject<Record<string, unknown>>(r3.text);
      if (!r3Obj) {
        steps.push({
          stage: 'decision',
          provider: first.provider,
          model: first.slot.model,
          effort: first.slot.effort,
          role: '协作仲裁失败 #1',
          round: 3,
          durationMs: r3.durationMs,
          summary: 'INVALID JSON',
        });
        return {
          runId,
          timestamp: Date.now(),
          topology,
          orchestratorEnabled: true,
          decisionMode: 'collaborate',
          executionStrategy: hasExecutors
            ? activeExecutors.length >= 2
              ? config.executionStrategy
              : 'single'
            : 'none',
          approved: false,
          consensusStatus: 'INVALID',
          deliverables: [
            {
              id: 'collab_invalid',
              title: `协作第 3 轮仲裁输出无效 JSON（已终止 · ${firstLabel}）`,
              providerLabel: providerName(first.provider),
              model: first.slot.model,
              effort: first.slot.effort,
              content: `> ⚠️ 状态：\`INVALID\`。第 3 轮仲裁者 **${firstLabel}** 未输出有效 JSON，已中止后续执行。\n\n---\n\n${r3.text}`,
            },
          ],
          steps,
          totalDurationMs: Date.now() - startedAt,
        };
      }

      consensusCard = parseDecisionCard(r3.text);
      consensusStatus = 'ARBITRATED';
      consensusApproved = false;
      steps.push({
        stage: 'decision',
        provider: first.provider,
        model: first.slot.model,
        effort: first.slot.effort,
        role: '协作单边仲裁 #1',
        round: 3,
        durationMs: r3.durationMs,
        summary: consensusCard.stance || '已生成单边仲裁方案（非双模型共识）',
      });

      if (hasExecutors && isWritablePermission(ceilingConfig.permissions)) {
        return {
          runId,
          timestamp: Date.now(),
          topology,
          orchestratorEnabled: true,
          decisionMode: 'collaborate',
          executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
          approved: false,
          consensusStatus: 'ARBITRATED',
          deliverables: [
            {
              id: 'collab_arbitrated_halted',
              title: `协作未达成双模型共识 · 仲裁方案已阻断可写执行（${firstLabel} 仲裁）`,
              providerLabel: providerName(first.provider),
              model: first.slot.model,
              effort: first.slot.effort,
              content: `> ⚠️ 状态：\`ARBITRATED\`（非双模型共识）。当前处于可写权限模式，已阻止非共识仲裁方案自动修改工作区文件。\n\n---\n\n${consensusCard.finalAnswer || formatPlanText(consensusCard)}`,
            },
          ],
          steps,
          totalDurationMs: Date.now() - startedAt,
        };
      }
    }

    if (!hasExecutors) {
      return {
        runId,
        timestamp: Date.now(),
        topology,
        orchestratorEnabled: true,
        decisionMode: 'collaborate',
        executionStrategy: 'none',
        approved: consensusApproved,
        consensusStatus,
        deliverables: [
          {
            id: consensusStatus === 'CONSENSUS' ? 'collab_consensus' : 'collab_arbitrated',
            title:
              consensusStatus === 'CONSENSUS'
                ? `双模型共识成果（${firstLabel} × ${secondLabel}）`
                : `仲裁方案（非双模型共识 · ${firstLabel} 仲裁）`,
            providerLabel: `${providerName(first.provider)} × ${providerName(second.provider)}`,
            model: `${first.slot.model} × ${second.slot.model}`,
            effort: `${first.slot.effort}/${second.slot.effort}`,
            content:
              consensusStatus === 'CONSENSUS'
                ? consensusCard.finalAnswer || formatPlanText(consensusCard)
                : `> ⚠️ 状态：\`${consensusStatus}\`（由 ${firstLabel} 单边仲裁，非双模型共同同意）。\n\n---\n\n${consensusCard.finalAnswer || formatPlanText(consensusCard)}`,
          },
        ],
        steps,
        totalDurationMs: Date.now() - startedAt,
      };
    }

    const rawDeliverables = await runExecutorStage([
      {
        sourceTitle:
          consensusStatus === 'CONSENSUS'
            ? `${firstLabel} × ${secondLabel} 共识`
            : `[Arbitrated] ${firstLabel}`,
        card: consensusCard,
      },
    ]);
    const deliverables =
      consensusStatus === 'ARBITRATED'
        ? rawDeliverables.map((d) => ({
            ...d,
            title: `[Arbitrated — Not Dual Consensus] ${d.title}`,
            content: `> ⚠️ 状态：\`ARBITRATED\`（基于 ${firstLabel} 单边仲裁于只读模式执行，非双模型共识）。\n\n---\n\n${d.content}`,
          }))
        : rawDeliverables;

    return {
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'collaborate',
      executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
      approved: consensusApproved,
      consensusStatus,
      deliverables,
      steps,
      totalDurationMs: Date.now() - startedAt,
    };
  }

  // Mode C: SUPERVISE (排在第1位的是审查者，第2位为主干产出；只有审查者通过后输出1份)
  const reviewer = first;
  const worker = second;
  const reviewerLabel = firstLabel;
  const workerLabel = secondLabel;

  let currentDraft = '';
  let lastFixes: string[] = [];
  let approved = false;
  let reviewerComment = '';

  const preExecMaxRounds = hasExecutors ? Math.max(1, config.maxRounds - 1) : config.maxRounds;

  for (let round = 1; round <= preExecMaxRounds; round++) {
    const workerPrompt =
      round === 1
        ? hasExecutors
          ? `${compactTask}\n\n请作为方案产出者提出紧凑的执行方案（≤240字），将接受 ${reviewerLabel} 严格审查。输出 JSON：\n{"stance":"核心方案","plan":["步骤1","步骤2"],"risks":["边界"],"gptSubtasks":["GPT子任务"],"geminiSubtasks":["Gemini子任务"]}`
          : `${compactTask}\n\n请作为主干产出者直接给出完整高质量回答（将由 ${reviewerLabel} 严格审查）。`
        : `任务：${task}\n\n你上一版产出：\n${currentDraft}\n\n审查者（${reviewerLabel}）打回要求：\n- ${lastFixes.join('\n- ')}\n\n请精准针对上述问题修改并给出完整更新版。`;

    const workerRes = await runner.run(
      {
        provider: worker.provider,
        model: worker.slot.model,
        effort: worker.slot.effort,
        prompt: workerPrompt,
      },
      readOnlyConfig,
      ceilingConfig,
    );
    currentDraft = workerRes.text;
    steps.push({
      stage: 'decision',
      provider: worker.provider,
      model: worker.slot.model,
      effort: worker.slot.effort,
      role: '被监督产出者 #2',
      round,
      durationMs: workerRes.durationMs,
      summary: currentDraft.slice(0, 100),
    });

    const auditPrompt = `${compactTask}

请作为严格审查者（#1）审核下面来自 ${workerLabel} 的产出：
---
${currentDraft}
---
请严格检查事实、逻辑漏洞、边界条件和完整性，只输出 JSON（issues 必须为字符串数组）：
{"verdict":"PASS 或 REVISE","issues":["发现的问题（若PASS必须为空数组 []）"],"fixes":["需要修改的具体要求（简明要点）"],"finalSummary":"若PASS可附带一句简短确认或补充"}`;

    const auditRes = await runner.run(
      {
        provider: reviewer.provider,
        model: reviewer.slot.model,
        effort: reviewer.slot.effort,
        prompt: auditPrompt,
      },
      readOnlyConfig,
      ceilingConfig,
    );
    const verdict = parseReviewVerdict(auditRes.text);
    steps.push({
      stage: 'supervise_gate',
      provider: reviewer.provider,
      model: reviewer.slot.model,
      effort: reviewer.slot.effort,
      role: '审查者 #1',
      round,
      durationMs: auditRes.durationMs,
      summary: `${verdict.verdict}: ${verdict.issues.join('；') || '通过'}`,
    });

    if (verdict.verdict === 'PASS') {
      approved = true;
      reviewerComment = verdict.finalSummary || `${reviewerLabel} 审查通过`;
      break;
    }
    approved = false;
    lastFixes = verdict.fixes.length > 0 ? verdict.fixes : verdict.issues;
    reviewerComment = `${verdict.verdict === 'INVALID' ? '审查输出无效' : '待修正'}：${lastFixes.join('；')}`;
  }

  if (!hasExecutors) {
    const finalContent = approved
      ? currentDraft
      : `> ⚠️ 已达到监督最大轮次（${config.maxRounds} 轮），审查者 **${reviewerLabel}** 尚未给出 PASS。\n> **保留意见**：${reviewerComment}\n\n---\n\n${currentDraft}`;
    return {
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'supervise',
      executionStrategy: 'none',
      approved,
      reviewerComment,
      deliverables: [
        {
          id: 'supervise_result',
          title: approved
            ? `监督审查通过（审查：${reviewerLabel} ｜ 产出：${workerLabel}）`
            : `监督未通过（已达 ${config.maxRounds} 轮上限）`,
          providerLabel: `${reviewerLabel} 监督 ${workerLabel}`,
          model: worker.slot.model,
          effort: worker.slot.effort,
          content: finalContent,
        },
      ],
      steps,
      totalDurationMs: Date.now() - startedAt,
    };
  }

  // Always halt before execution if pre-execution supervision did not strictly PASS (including maxRounds === 1)
  if (!approved) {
    return {
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'supervise',
      executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
      approved: false,
      reviewerComment,
      deliverables: [
        {
          id: 'supervise_precheck_rejected',
          title: `监督预审未通过（已阻止进入执行层 · 审查：${reviewerLabel}）`,
          providerLabel: `${reviewerLabel} 监督 ${workerLabel}`,
          model: worker.slot.model,
          effort: worker.slot.effort,
          content: `> ⚠️ 执行前方案审查未通过（${reviewerComment}），已按监督门禁阻断，未调用执行层。\n\n---\n\n${currentDraft}`,
        },
      ],
      steps,
      totalDurationMs: Date.now() - startedAt,
    };
  }

  // Executors run the approved plan, then #1 Reviewer conducts final PASS/REVISE gate
  const planCard = parseDecisionCard(currentDraft);
  const execDeliverables = await runExecutorStage([{ sourceTitle: workerLabel, card: planCard }]);
  const combinedExecBody = execDeliverables
    .map((d) => (execDeliverables.length > 1 ? `## ${d.title}\n\n${d.content}` : d.content))
    .join('\n\n---\n\n');

  const finalGatePrompt = `${compactTask}

以下是执行层根据规划生成的最终交付件，请作为审查者（#1）进行终审验收：
---
${combinedExecBody}
---
只输出严格 JSON：
{"verdict":"PASS 或 REVISE","issues":["遗留问题"],"fixes":["修改建议"],"finalSummary":"审查结论"}`;

  const gateRes = await runner.run(
    {
      provider: reviewer.provider,
      model: reviewer.slot.model,
      effort: reviewer.slot.effort,
      prompt: finalGatePrompt,
    },
    readOnlyConfig,
    ceilingConfig,
  );
  const gateVerdict = parseReviewVerdict(gateRes.text);
  steps.push({
    stage: 'supervise_gate',
    provider: reviewer.provider,
    model: reviewer.slot.model,
    effort: reviewer.slot.effort,
    role: '最终交付审查者 #1',
    round: config.maxRounds,
    durationMs: gateRes.durationMs,
    summary: `${gateVerdict.verdict}: ${gateVerdict.issues.join('；') || '终审通过'}`,
  });

  approved = gateVerdict.verdict === 'PASS';
  reviewerComment = approved
    ? gateVerdict.finalSummary || `${reviewerLabel} 终审通过`
    : `终审未通过：${(gateVerdict.issues.length > 0 ? gateVerdict.issues : gateVerdict.fixes).join('；')}`;

  if (!approved) {
    // If single executor and not approved, we still emit 1 clearly-flagged deliverable without exceeding budget
    const flagged = execDeliverables.map((d) => ({
      ...d,
      title: `${d.title}（⚠️ 终审待修正）`,
      content: `> ⚠️ 审查者 **${reviewerLabel}** 终审给出 REVISE：${reviewerComment}\n\n---\n\n${d.content}`,
    }));
    return {
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'supervise',
      executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
      approved: false,
      reviewerComment,
      deliverables: flagged,
      steps,
      totalDurationMs: Date.now() - startedAt,
    };
  }

  // Approved: if 1 deliverable return as-is; if dual-compare executors produced 2, merge into 1 approved summary or keep gated output
  const gatedDeliverable: DeliverableItem =
    execDeliverables.length === 1
      ? {
          ...execDeliverables[0],
          title: `${execDeliverables[0].title}（已通过 ${reviewerLabel} 终审）`,
        }
      : {
          id: 'supervise_gated_exec',
          title: `终审通过交付（审查：${reviewerLabel}）`,
          providerLabel: execDeliverables.map((d) => d.providerLabel).join(' + '),
          model: execDeliverables.map((d) => d.model).join(' + '),
          effort: execDeliverables.map((d) => d.effort).join('/'),
          content: combinedExecBody,
        };

  return {
    runId,
    timestamp: Date.now(),
    topology,
    orchestratorEnabled: true,
    decisionMode: 'supervise',
    executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
    approved: true,
    reviewerComment,
    deliverables: [gatedDeliverable],
    steps,
    totalDurationMs: Date.now() - startedAt,
  };
}
