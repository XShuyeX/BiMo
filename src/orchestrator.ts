import crypto from 'node:crypto';
import {
  AutoRouteDecision,
  QualityPolicy,
  StructuredReviewVerdict,
  classifyTaskComplexity,
  extractJsonObject,
  isStringArrayStrict,
  needsFinalOutputReview,
  needsUnifiedEditor,
  normalizeQualityPolicy,
  parseConsistencyCheck,
  parseStructuredReviewVerdict,
} from './quality.js';
import { ModelRunner } from './runners.js';
import {
  ConsensusStatus,
  DeliverableItem,
  ExecutionStepTrace,
  MIN_SUPERVISE_EXEC_ROUNDS,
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
  repeatLimit?: number;
  quality?: Partial<QualityPolicy>;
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

export interface CollaborateReviewResult {
  valid: boolean;
  agreed: boolean;
  proposalId: string;
  edits: string[];
  requiredChanges: string[];
}

export function computeProposalId(card: DecisionCard): string {
  const canonical = JSON.stringify({
    stance: card.stance.trim(),
    plan: card.plan,
    risks: card.risks,
    gptSubtasks: card.gptSubtasks,
    geminiSubtasks: card.geminiSubtasks,
    finalAnswer: card.finalAnswer?.trim() ?? '',
  });
  return `prop_${crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 10)}`;
}

export function hasSubstantiveProposal(card: DecisionCard): boolean {
  return (
    card.plan.some((step) => step.trim().length > 0) ||
    Boolean(card.finalAnswer && card.finalAnswer.trim().length > 0)
  );
}

export function parseCollaborateReview(
  raw: string,
  expectedProposalId: string,
  expectedPlan: string[] = [],
): CollaborateReviewResult {
  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (!obj) {
    return {
      valid: false,
      agreed: false,
      proposalId: '',
      edits: ['Collaborator review output missing valid JSON object'],
      requiredChanges: [],
    };
  }
  const proposalId = typeof obj.proposalId === 'string' ? obj.proposalId.trim() : '';
  if (typeof obj.agreed !== 'boolean' || !proposalId || !isStringArrayStrict(obj.edits)) {
    return {
      valid: false,
      agreed: false,
      proposalId,
      edits: ['Review JSON must include string "proposalId", boolean "agreed", and string[] "edits"'],
      requiredChanges: [],
    };
  }
  if (obj.requiredChanges !== undefined && !isStringArrayStrict(obj.requiredChanges)) {
    return {
      valid: false,
      agreed: false,
      proposalId,
      edits: ['"requiredChanges" must be an array of strings'],
      requiredChanges: [],
    };
  }
  const edits = obj.edits.map((s) => s.trim()).filter((s) => s.length > 0);
  const requiredChanges = obj.requiredChanges
    ? obj.requiredChanges.map((s) => s.trim()).filter((s) => s.length > 0)
    : [];

  if (proposalId !== expectedProposalId) {
    return {
      valid: false,
      agreed: false,
      proposalId,
      edits: [`Reviewed proposalId "${proposalId}" does not match candidate "${expectedProposalId}"`],
      requiredChanges,
    };
  }

  // Claiming agreed=true while requesting changes or submitting a modified plan is not agreement.
  const suppliedPlan =
    obj.mergedPlan !== undefined
      ? toStringArray(obj.mergedPlan)
      : obj.plan !== undefined
        ? toStringArray(obj.plan)
        : null;
  const planChanged =
    suppliedPlan !== null &&
    JSON.stringify(suppliedPlan) !== JSON.stringify(expectedPlan);

  if (obj.agreed && (requiredChanges.length > 0 || planChanged)) {
    return {
      valid: true,
      agreed: false,
      proposalId,
      edits: edits.length > 0 ? edits : ['Reviewer proposed changes while marking agreed=true'],
      requiredChanges: requiredChanges.length > 0 ? requiredChanges : suppliedPlan ?? [],
    };
  }

  return {
    valid: true,
    agreed: obj.agreed,
    proposalId,
    edits,
    requiredChanges,
  };
}

export function parseCollaborateRound2(raw: string): CollaborateRound2 {
  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (!obj || typeof obj.agreed !== 'boolean' || !isStringArrayStrict(obj.edits)) {
    return {
      valid: false,
      agreed: false,
      edits: ['Collaborator output missing valid JSON object, boolean "agreed", or string[] "edits"'],
      mergedPlan: raw.trim() ? [raw.trim().slice(0, 600)] : [],
      gptSubtasks: [],
      geminiSubtasks: [],
      finalAnswer: undefined,
    };
  }
  const mergedPlan = toStringArray(obj.mergedPlan ?? obj.plan);
  const finalAnswer = typeof obj.finalAnswer === 'string' ? obj.finalAnswer.trim() : undefined;
  const hasContent = mergedPlan.length > 0 || Boolean(finalAnswer);
  return {
    valid: obj.agreed ? hasContent : true,
    agreed: obj.agreed && hasContent,
    edits: toStringArray(obj.edits),
    mergedPlan,
    gptSubtasks: toStringArray(obj.gptSubtasks),
    geminiSubtasks: toStringArray(obj.geminiSubtasks),
    finalAnswer,
  };
}

export function parseReviewVerdict(raw: string): ReviewVerdict {
  const parsed = parseStructuredReviewVerdict(raw, { severityGate: 'strict', factVerification: true });
  return {
    verdict: parsed.verdict,
    issues: parsed.issues,
    fixes: parsed.fixes,
    finalSummary: parsed.finalSummary,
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

function buildReworkExcerpt(previousOutput: string, fixes: string[], maxLen = 4000): string {
  const text = previousOutput.trim();
  if (text.length <= maxLen) return text;

  const head = text.slice(0, 1800);
  const tail = text.slice(-1400);
  const tokens = fixes
    .join(' ')
    .split(/[^a-zA-Z0-9_\u4e00-\u9fff]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 12);

  const middleLines: string[] = [];
  if (tokens.length > 0) {
    const midSlice = text.slice(1800, text.length - 1400);
    for (const line of midSlice.split(/\r?\n/)) {
      if (tokens.some((tok) => line.toLowerCase().includes(tok.toLowerCase()))) {
        middleLines.push(line);
        if (middleLines.join('\n').length >= 700) break;
      }
    }
  }

  return [
    head,
    middleLines.length > 0
      ? `\n... [matched issue context] ...\n${middleLines.join('\n')}\n... [omitted middle excerpt] ...\n`
      : `\n... [${text.length - 3200} chars omitted] ...\n`,
    tail,
  ].join('');
}

function splitSubtasks(
  card: DecisionCard,
  taskContext: string,
): { gptTask: string; geminiTask: string } {
  const planLines = card.plan.length > 0 ? card.plan.join('\n- ') : card.stance || taskContext;
  const gptItems =
    card.gptSubtasks.length > 0
      ? card.gptSubtasks
      : ['负责逻辑严谨性核查、边界条件校验与结构化关键段落输出'];
  const geminiItems =
    card.geminiSubtasks.length > 0
      ? card.geminiSubtasks
      : ['负责整体内容整合、表达润色与易读性组织'];

  return {
    gptTask: `${taskContext}\n\n既定规划：\n- ${planLines}\n\n你（GPT 执行节点）的子任务：\n- ${gptItems.join('\n- ')}\n请直接输出高质量成品，保持精炼。`,
    geminiTask: `${taskContext}\n\n既定规划：\n- ${planLines}\n\n你（Gemini 执行节点）的子任务：\n- ${geminiItems.join('\n- ')}\n请直接输出高质量成品，保持精炼。`,
  };
}

export async function runOrchestration(input: OrchestrateInput): Promise<OrchestrationResult> {
  const startedAt = Date.now();
  const { task, contextBrief, runner } = input;
  const qualityPolicy = input.quality ? normalizeQualityPolicy(input.quality) : null;
  let config = input.config;
  let autoRouteDecision: AutoRouteDecision | undefined;
  if (qualityPolicy?.autoRoute === 'smart' && config.orchestratorEnabled) {
    const routed = classifyTaskComplexity(task, contextBrief, config);
    if (routed.tier === 'simple' || routed.tier === 'moderate') {
      config = routed.appliedConfig;
      autoRouteDecision = routed.decision;
    }
  }

  const stage = (name: string): ModelRunner => ({
    run: (req, cfg, cap) => runner.run({ ...req, stage: name }, cfg, cap),
  });
  const ceilingConfig = config;
  const readOnlyConfig = withReadOnlyPermissions(config);
  const runId = makeRunId();
  const steps: ExecutionStepTrace[] = [];
  const compactTask = buildCompactTaskBlock(task, contextBrief);
  const runWarnings: string[] = [];
  const advisorySet = new Set<string>();
  const qualityStats = {
    blockers: 0,
    majors: 0,
    minors: 0,
    exaggerationsCaught: 0,
    consistencyPassed: null as boolean | null,
    consistencyRepaired: false,
  };
  const recordVerdictStats = (v: StructuredReviewVerdict) => {
    qualityStats.blockers += v.blockers.length;
    qualityStats.majors += v.majors.length;
    qualityStats.minors += v.minors.length;
    qualityStats.exaggerationsCaught += v.unverifiedClaims.length;
    for (const note of v.advisories) advisorySet.add(note);
  };
  const reviewJsonSpec = (issuePlaceholder: string, fixPlaceholder: string) =>
    qualityPolicy
      ? `{"verdict":"PASS 或 REVISE","blockers":["阻塞事实/逻辑/遗漏问题（无则[]）"],"majors":["重要可优化项（无则[]）"],"minors":["轻微或风格建议（无则[]）"],"unverifiedClaims":["夸大完成度或未经证实断言（无则[]）"],"issues":["${issuePlaceholder}"],"fixes":["${fixPlaceholder}"],"finalSummary":"审查结论"}`
      : `{"verdict":"PASS 或 REVISE","issues":["${issuePlaceholder}"],"fixes":["${fixPlaceholder}"],"finalSummary":"审查结论"}`;
  const parseVerdict = (raw: string): StructuredReviewVerdict => {
    const parsed = parseStructuredReviewVerdict(raw, {
      severityGate: qualityPolicy?.severityGate ?? 'strict',
      factVerification: qualityPolicy?.factVerification ?? true,
    });
    if (qualityPolicy) recordVerdictStats(parsed);
    return parsed;
  };
  const withQualityMeta = (res: OrchestrationResult): OrchestrationResult => ({
    ...res,
    ...(runWarnings.length ? { warnings: [...(res.warnings ?? []), ...runWarnings] } : {}),
    ...(advisorySet.size ? { advisories: [...advisorySet] } : {}),
    ...(autoRouteDecision ? { autoRouteDecision } : {}),
    ...(qualityPolicy ? { qualityStats } : {}),
  });

  // Branch 1: Normal single-model mode
  if (!config.orchestratorEnabled) {
    const { provider, model, effort } = config.normal;
    const res = await stage('Direct').run(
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

    return withQualityMeta({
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
    });
  }

  // Branch 2: Orchestrator mode
  const activeDecisions = getActiveDecisionSlots(config);
  const activeExecutors = getActiveExecutionSlots(config);
  const hasExecutors = activeExecutors.length > 0;
  const topology = getTopologyTag(config);

  interface RevisionFeedback {
    reviewerLabel: string;
    previousOutput: string;
    fixes: string[];
    round?: number;
  }

  const runExecutorStage = async (
    approvedCards: Array<{ sourceTitle: string; card: DecisionCard }>,
    revisionFeedback?: RevisionFeedback,
  ): Promise<DeliverableItem[]> => {
    const revisionSuffix = revisionFeedback
      ? `\n\n【来自审查者 ${revisionFeedback.reviewerLabel} 的返工修改要求】：\n- ${revisionFeedback.fixes.join('\n- ')}\n\n上一版交付参考：\n${buildReworkExcerpt(revisionFeedback.previousOutput, revisionFeedback.fixes)}`
      : '';
    const execRoundNum = revisionFeedback?.round ?? 1;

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
        const prompt = `${compactTask}\n\n已批准的决策规划（来自 ${item.sourceTitle}）：\n${planText}${revisionSuffix}\n\n请按上述规划直接完成最终交付内容，语言自然严谨。`;
        const res = await stage('Execute').run(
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
          role: revisionFeedback ? `返工执行 (${item.sourceTitle})` : `执行者 (${item.sourceTitle})`,
          round: execRoundNum,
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
        const prompt = `${compactTask}\n\n既定决策方案：\n${planText}${revisionSuffix}\n\n请独立完成最终高质量交付内容。`;

        const [gptRes, geminiRes] = await Promise.all([
          stage('Compare output').run(
            { provider: 'gpt', model: gptExec.slot.model, effort: gptExec.slot.effort, prompt },
            compareExecConfig,
            ceilingConfig,
          ),
          stage('Compare output').run(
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
      const splitBase = splitSubtasks(item.card, compactTask);
      const gptTask = `${splitBase.gptTask}${revisionSuffix}`;
      const geminiTask = `${splitBase.geminiTask}${revisionSuffix}`;
      let gptRes;
      let geminiRes;
      if (writableWorkspace) {
        gptRes = await stage('Split').run(
          {
            provider: 'gpt',
            model: gptExec.slot.model,
            effort: gptExec.slot.effort,
            prompt: gptTask,
          },
          ceilingConfig,
          ceilingConfig,
        );
        geminiRes = await stage('Split').run(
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
          stage('Split').run(
            {
              provider: 'gpt',
              model: gptExec.slot.model,
              effort: gptExec.slot.effort,
              prompt: gptTask,
            },
            ceilingConfig,
            ceilingConfig,
          ),
          stage('Split').run(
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

  const pickProviderSlot = (provider: ProviderId): SlotConfig => {
    const dec = config.decisionModels[provider];
    if (dec.enabled) return dec;
    const exec = config.executionModels[provider];
    if (exec.enabled) return exec;
    return dec;
  };

  const applyPostExecQuality = async (
    initialDeliverables: DeliverableItem[],
    approvedCards: Array<{ sourceTitle: string; card: DecisionCard }>,
    alreadyReviewed: boolean,
  ): Promise<{
    deliverables: DeliverableItem[];
    approved: boolean | null;
    factCheckPassed: boolean | null;
    unifiedEdited: boolean;
    reviewerComment?: string;
  }> => {
    if (!qualityPolicy) {
      return {
        deliverables: initialDeliverables,
        approved: alreadyReviewed ? true : null,
        factCheckPassed: null,
        unifiedEdited: false,
      };
    }

    let deliverables = initialDeliverables;
    let approved: boolean | null = alreadyReviewed ? true : null;
    let factCheckPassed: boolean | null = alreadyReviewed ? true : null;
    let unifiedEdited = false;
    let reviewerComment: string | undefined;

    if (!alreadyReviewed && needsFinalOutputReview(config, qualityPolicy)) {
      const reviewerSlot =
        config.decisionModels.gpt.enabled
          ? { provider: 'gpt' as const, slot: config.decisionModels.gpt }
          : activeDecisions[0] ?? { provider: 'gpt' as const, slot: pickProviderSlot('gpt') };
      const revLabel = modelLabel(reviewerSlot.provider, reviewerSlot.slot.model);
      const issueLog: string[] = [];
      let revApproved = false;
      const planSummary = approvedCards
        .map((c) => `${c.sourceTitle}: ${formatPlanText(c.card)}`)
        .join('\n\n');

      for (let attempt = 1; attempt <= 2; attempt++) {
        const body = deliverables
          .map((d) => (deliverables.length > 1 ? `## ${d.title}\n\n${d.content}` : d.content))
          .join('\n\n---\n\n');
        const verifyPrompt = `${compactTask}

已批准规划摘要：
${planSummary.slice(0, 1200)}

以下是执行层交付的成品内容，请进行最终质量与事实核验（第 ${attempt}/2 次）：
---
${body}
---
严格核查：1）是否完整满足用户需求；2）是否存在事实错误、遗漏细节或执行阶段新引入的漏洞；3）是否存在夸大结果（如将未验证或局部测试写成全面完成）。
只输出严格 JSON：
${reviewJsonSpec('阻塞或遗漏问题（PASS且无阻塞项则[]）', '需要修复的要点（PASS时[]）')}`;

        const gateRes = await stage('Verify output').run(
          {
            provider: reviewerSlot.provider,
            model: reviewerSlot.slot.model,
            effort: reviewerSlot.slot.effort,
            prompt: verifyPrompt,
          },
          readOnlyConfig,
          ceilingConfig,
        );
        const verdict = parseVerdict(gateRes.text);
        steps.push({
          stage: 'supervise_gate',
          provider: reviewerSlot.provider,
          model: reviewerSlot.slot.model,
          effort: reviewerSlot.slot.effort,
          role: '最终成品核验',
          round: attempt,
          durationMs: gateRes.durationMs,
          summary: `${verdict.verdict}: ${verdict.issues.join('；') || '核验通过'}`,
        });

        if (verdict.verdict === 'PASS') {
          revApproved = true;
          reviewerComment = verdict.finalSummary || `${revLabel} 最终成品核验通过`;
          break;
        }

        const fixes = verdict.fixes.length > 0 ? verdict.fixes : verdict.issues;
        issueLog.push(`第 ${attempt} 次成品核验 (${verdict.verdict})：${fixes.join('；')}`);
        reviewerComment = `${verdict.verdict === 'INVALID' ? '成品核验输出无效' : '成品待修正'}：${fixes.join('；')}`;

        if (attempt === 1) {
          deliverables = await runExecutorStage(approvedCards, {
            reviewerLabel: revLabel,
            previousOutput: body,
            fixes,
            round: 2,
          });
        }
      }

      approved = revApproved;
      factCheckPassed = revApproved;

      if (!revApproved) {
        deliverables = deliverables.map((d) => ({
          ...d,
          title: `${d.title}（⚠️ 最终成品核验未通过 · 附问题报告）`,
          content: `> ⚠️ 最终成品核验未通过（审查者 **${revLabel}**），请勿直接采信未解决项：\n>\n${issueLog.map((i) => `> - ${i}`).join('\n')}\n\n---\n\n${d.content}`,
        }));
        return { deliverables, approved: false, factCheckPassed: false, unifiedEdited: false, reviewerComment };
      }
    }

    if (needsUnifiedEditor(config, qualityPolicy)) {
      const editorSlot = pickProviderSlot('gemini');
      const checkerSlot = pickProviderSlot('gpt');
      const preEditContent = deliverables
        .map((d) => (deliverables.length > 1 ? `## ${d.title}\n\n${d.content}` : d.content))
        .join('\n\n---\n\n');

      let repairNote = '';
      for (let pass = 1; pass <= (qualityPolicy.factVerification ? 2 : 1); pass++) {
        const unifyPrompt = `${compactTask}

请作为最终统一编辑，把下方多分支/多阶段结果整合为一篇结构清晰、自然易懂、去重后的单一最终答复：
- 消除「GPT 分支」「Gemini 分支」等机械拼接标题和重复内容
- 删除套话、空洞免责声明和过度防御性冗余表述
- 严格保留所有已核实的数据、事实依据、关键约束与现实风险，绝不夸大完成度或确定性
${repairNote ? `\n⚠️ 上一版编辑存在事实一致性问题，必须精准修复：\n${repairNote}\n` : ''}
原始已验证内容：
---
${preEditContent}
---
请直接输出整合后的最终正本。`;

        const editRes = await stage('Unify output').run(
          {
            provider: 'gemini',
            model: editorSlot.model,
            effort: editorSlot.effort,
            prompt: unifyPrompt,
          },
          readOnlyConfig,
          ceilingConfig,
        );
        steps.push({
          stage: 'execution',
          provider: 'gemini',
          model: editorSlot.model,
          effort: editorSlot.effort,
          role: pass === 1 ? '最终统一编辑' : '事实一致性修复编辑',
          round: pass,
          durationMs: editRes.durationMs,
          summary: editRes.text.slice(0, 120),
        });

        if (!qualityPolicy.factVerification) {
          deliverables = [
            {
              id: 'unified_final',
              title: `统一整合交付（${modelLabel('gemini', editorSlot.model)} 编辑）`,
              providerLabel: 'BiMo Unified',
              model: editorSlot.model,
              effort: editorSlot.effort,
              content: editRes.text,
            },
          ];
          unifiedEdited = true;
          break;
        }

        const verifyConsPrompt = `请对照“编辑前已验证正文”与“编辑后整合稿”，严格核查是否存在事实丢失、新增夸大或前后矛盾。

=== 编辑前已验证正文 ===
${preEditContent}

=== 编辑后整合稿 ===
${editRes.text}

只输出严格 JSON：
{"consistent":true,"droppedFacts":["编辑后遗漏的关键事实/数字/风险（无则[]）"],"addedExaggerations":["编辑后新增的夸大或未经证实断言（无则[]）"],"contradictions":["前后矛盾点（无则[]）"],"fixes":["需补回或修正的要点（无则[]）"]}`;

        const consRes = await stage('Verify consistency').run(
          {
            provider: 'gpt',
            model: checkerSlot.model,
            effort: checkerSlot.effort,
            prompt: verifyConsPrompt,
          },
          readOnlyConfig,
          ceilingConfig,
        );
        const check = parseConsistencyCheck(consRes.text);
        steps.push({
          stage: 'supervise_gate',
          provider: 'gpt',
          model: checkerSlot.model,
          effort: checkerSlot.effort,
          role: '编辑前后事实一致性核查',
          round: pass,
          durationMs: consRes.durationMs,
          summary: check.consistent
            ? 'consistent=true'
            : `consistent=false: ${[...check.droppedFacts, ...check.addedExaggerations, ...check.contradictions].join('；')}`,
        });

        if (check.consistent) {
          qualityStats.consistencyPassed = true;
          if (pass === 2) qualityStats.consistencyRepaired = true;
          factCheckPassed = factCheckPassed === false ? false : true;
          deliverables = [
            {
              id: 'unified_final',
              title: `统一整合交付（${modelLabel('gemini', editorSlot.model)} 编辑 · ${modelLabel('gpt', checkerSlot.model)} 事实核对）`,
              providerLabel: 'GPT × Gemini',
              model: `${editorSlot.model} + ${checkerSlot.model}`,
              effort: `${editorSlot.effort}/${checkerSlot.effort}`,
              content: editRes.text,
            },
          ];
          unifiedEdited = true;
          break;
        }

        if (pass === 1) {
          const allNotes = [
            ...check.droppedFacts.map((s) => `遗漏事实：${s}`),
            ...check.addedExaggerations.map((s) => `新增夸大：${s}`),
            ...check.contradictions.map((s) => `矛盾：${s}`),
            ...check.fixes,
          ];
          repairNote = allNotes.map((s) => `- ${s}`).join('\n');
          qualityStats.exaggerationsCaught += check.addedExaggerations.length;
        } else {
          qualityStats.consistencyPassed = false;
          runWarnings.push('Unified edit failed fact-consistency check; returned verified pre-edit deliverable.');
          unifiedEdited = false;
        }
      }
    }

    return { deliverables, approved, factCheckPassed, unifiedEdited, reviewerComment };
  };

  // Single decision model enabled
  if (activeDecisions.length === 1) {
    const sole = activeDecisions[0];
    const soleLabel = modelLabel(sole.provider, sole.slot.model);

    if (!hasExecutors) {
      const res = await stage('Direct').run(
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
      return withQualityMeta({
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
      });
    }

    const planPrompt = `${compactTask}

请作为决策规划者，输出严格 JSON（不要输出多余废话），将规划压缩在 220 字以内，并把适合执行层的子任务拆给 GPT 和 Gemini：
{"stance":"一句话核心思路","plan":["步骤1","步骤2"],"risks":["边界/风险"],"gptSubtasks":["适合严谨逻辑/校验的子任务"],"geminiSubtasks":["适合整合/表达的子任务"]}`;

    const decRes = await stage('Plan').run(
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

    const singleExecCards = [{ sourceTitle: soleLabel, card }];
    const rawDeliverables = await runExecutorStage(singleExecCards);
    const post = await applyPostExecQuality(rawDeliverables, singleExecCards, false);
    return withQualityMeta({
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'single',
      executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
      approved: post.approved,
      factCheckPassed: post.factCheckPassed,
      unifiedEdited: post.unifiedEdited,
      ...(post.reviewerComment ? { reviewerComment: post.reviewerComment } : {}),
      deliverables: post.deliverables,
      steps,
      totalDurationMs: Date.now() - startedAt,
    });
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
      stage('Compare').run(
        {
          provider: first.provider,
          model: first.slot.model,
          effort: first.slot.effort,
          prompt: isolatedPrompt,
        },
        readOnlyConfig,
        ceilingConfig,
      ),
      stage('Compare').run(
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

  // Mode B: COLLABORATE (初稿后综合为单一候选方案 V_r 并计算 proposalId，双方针对同一候选方案做最多 N 次审核；双方确认同一 proposalId 即 CONSENSUS，否则附分歧报告并阻断执行)
  if (config.decisionMode === 'collaborate') {
    const r1Prompt = `${compactTask}

请用极简 JSON 卡片输出你的核心方案（总长度 ≤ 220 字，避免废话）：
{"stance":"核心判断","plan":["要点1","要点2"],"risks":["关键风险"],"gptSubtasks":["适合GPT执行的拆单"],"geminiSubtasks":["适合Gemini执行的拆单"]${hasExecutors ? '' : ',"finalAnswer":"若直接交付的精炼初稿"'}}`;

    const [r1A, r1B] = await Promise.all([
      stage('Draft').run(
        { provider: first.provider, model: first.slot.model, effort: first.slot.effort, prompt: r1Prompt },
        readOnlyConfig,
        ceilingConfig,
      ),
      stage('Draft').run(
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
        role: '协作初稿 #1',
        round: 0,
        durationMs: r1A.durationMs,
        summary: cardA.stance || r1A.text.slice(0, 100),
      },
      {
        stage: 'decision',
        provider: second.provider,
        model: second.slot.model,
        effort: second.slot.effort,
        role: '协作初稿 #2',
        round: 0,
        durationMs: r1B.durationMs,
        summary: cardB.stance || r1B.text.slice(0, 100),
      },
    );

    let consensusCard: DecisionCard = cardA;
    let approvedProposalId = '';
    let consensusStatus: ConsensusStatus = 'DISAGREEMENT';
    let consensusApproved = false;
    let roundsUsed = 0;
    let lastRoundInvalid = false;
    const disagreementLog: string[] = [];
    const rejected = new Map<string, number>();

    for (let reviewRound = 1; reviewRound <= config.maxRounds; reviewRound++) {
      const synthesizer = reviewRound % 2 === 1 ? first : second;
      const synthLabel = reviewRound % 2 === 1 ? firstLabel : secondLabel;
      const synthPrompt = `${compactTask}

请整合以下双方提案${disagreementLog.length > 0 ? '与上一轮审核修改意见' : ''}，生成单一统一候选方案 V${reviewRound}（供双方共同审核），严格输出非空 JSON：
- ${firstLabel} 初稿：${JSON.stringify(cardA)}
- ${secondLabel} 初稿：${JSON.stringify(cardB)}
${disagreementLog.length > 0 ? `- 前轮审核反馈：\n${disagreementLog.slice(-3).join('\n')}` : ''}

输出 JSON：
{"stance":"统一结论","plan":["步骤1","步骤2"],"risks":["边界"],"gptSubtasks":["GPT子任务"],"geminiSubtasks":["Gemini子任务"]${hasExecutors ? '' : ',"finalAnswer":"统一的完整最终回答"'}}`;

      const synthRes = await stage('Synthesize').run(
        {
          provider: synthesizer.provider,
          model: synthesizer.slot.model,
          effort: synthesizer.slot.effort,
          prompt: synthPrompt,
        },
        readOnlyConfig,
        ceilingConfig,
      );
      const candidateCard = parseDecisionCard(synthRes.text);
      const proposalId = computeProposalId(candidateCard);
      roundsUsed = reviewRound;

      steps.push({
        stage: 'decision',
        provider: synthesizer.provider,
        model: synthesizer.slot.model,
        effort: synthesizer.slot.effort,
        role: `候选方案 V${reviewRound} (${synthLabel})`,
        round: reviewRound,
        durationMs: synthRes.durationMs,
        summary: `${proposalId}: ${candidateCard.stance || synthRes.text.slice(0, 80)}`,
      });

      const draft = extractJsonObject<Record<string, unknown>>(synthRes.text);
      if (!draft || (draft.plan !== undefined && !isStringArrayStrict(draft.plan)) ||
          !hasSubstantiveProposal(candidateCard)) {
        lastRoundInvalid = true;
        disagreementLog.push(`第 ${reviewRound} 次审核：候选方案 ${proposalId} 内容为空，无法确认。`);
        continue;
      }

      const candidatePayload = JSON.stringify({
        proposalId,
        stance: candidateCard.stance,
        plan: candidateCard.plan,
        risks: candidateCard.risks,
        gptSubtasks: candidateCard.gptSubtasks,
        geminiSubtasks: candidateCard.geminiSubtasks,
        ...(candidateCard.finalAnswer ? { finalAnswer: candidateCard.finalAnswer } : {}),
      });

      const reviewCandidatePrompt = `${compactTask}

第 ${reviewRound}/${config.maxRounds} 次互审 —— 请审核下方同一份候选方案（版本 ${proposalId}）：
${candidatePayload}

若你完全认可该版本（不得再附带未解决修改），将 "agreed" 设为 true 且 "requiredChanges" 置空数组 []；否则设为 false 并列出 "requiredChanges"。必须回传完全一致的 "proposalId"：
{"proposalId":"${proposalId}","agreed":true,"edits":["审核意见"],"requiredChanges":[]}`;

      const [rA, rB] = await Promise.all([
        stage('Review proposal').run(
          {
            provider: first.provider,
            model: first.slot.model,
            effort: first.slot.effort,
            prompt: reviewCandidatePrompt,
          },
          readOnlyConfig,
          ceilingConfig,
        ),
        stage('Review proposal').run(
          {
            provider: second.provider,
            model: second.slot.model,
            effort: second.slot.effort,
            prompt: reviewCandidatePrompt,
          },
          readOnlyConfig,
          ceilingConfig,
        ),
      ]);

      const parsedA = parseCollaborateReview(rA.text, proposalId, candidateCard.plan);
      const parsedB = parseCollaborateReview(rB.text, proposalId, candidateCard.plan);

      steps.push(
        {
          stage: 'decision',
          provider: first.provider,
          model: first.slot.model,
          effort: first.slot.effort,
          role: '协作审核 #1',
          round: reviewRound,
          durationMs: rA.durationMs,
          summary: `${proposalId} valid=${parsedA.valid}, agreed=${parsedA.agreed}`,
        },
        {
          stage: 'decision',
          provider: second.provider,
          model: second.slot.model,
          effort: second.slot.effort,
          role: '协作审核 #2',
          round: reviewRound,
          durationMs: rB.durationMs,
          summary: `${proposalId} valid=${parsedB.valid}, agreed=${parsedB.agreed}`,
        },
      );

      if (parsedA.valid && parsedB.valid && parsedA.agreed && parsedB.agreed) {
        consensusStatus = 'CONSENSUS';
        consensusApproved = true;
        consensusCard = candidateCard;
        approvedProposalId = proposalId;
        break;
      }

      lastRoundInvalid = !parsedA.valid || !parsedB.valid;
      rejected.set(proposalId, (rejected.get(proposalId) ?? 0) + 1);
      consensusCard = candidateCard;
      approvedProposalId = proposalId;
      disagreementLog.push(
        `第 ${reviewRound} 次审核 (${proposalId})：#1(${firstLabel}) agreed=${parsedA.agreed}, valid=${parsedA.valid}${parsedA.requiredChanges.length || parsedA.edits.length ? ` [${[...parsedA.requiredChanges, ...parsedA.edits].join('；')}]` : ''}；#2(${secondLabel}) agreed=${parsedB.agreed}, valid=${parsedB.valid}${parsedB.requiredChanges.length || parsedB.edits.length ? ` [${[...parsedB.requiredChanges, ...parsedB.edits].join('；')}]` : ''}`,
      );
      if (input.repeatLimit && rejected.get(proposalId)! >= input.repeatLimit) {
        disagreementLog.push('Identical proposal rejected repeatedly. Stopped early.');
        break;
      }
    }

    if (!consensusApproved) {
      consensusStatus = lastRoundInvalid ? 'INVALID' : 'DISAGREEMENT';
      return withQualityMeta({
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
        consensusStatus,
        proposalId: approvedProposalId || undefined,
        roundsUsed,
        maxRounds: config.maxRounds,
        deliverables: [
          {
            id: 'collab_no_consensus',
            title: `协作未统一意见（已完成 ${roundsUsed}/${config.maxRounds} 次审核 · 附分歧报告）`,
            providerLabel: `${providerName(first.provider)} × ${providerName(second.provider)}`,
            model: `${first.slot.model} × ${second.slot.model}`,
            effort: `${first.slot.effort}/${second.slot.effort}`,
            content: [
              `> ⚠️ 状态：\`${consensusStatus}\`（已完成 ${roundsUsed}/${config.maxRounds} 次互审，双方未对同一候选版本 \`${approvedProposalId || '-'}\` 同时确认，已阻止进入执行层）。\n>\n> **分歧记录**：\n${disagreementLog.map((d) => `> - ${d}`).join('\n')}`,
              `### 候选方案快照\n${consensusCard.finalAnswer || formatPlanText(consensusCard)}`,
              `### #1 ${firstLabel} 初稿\n${cardA.finalAnswer || formatPlanText(cardA)}`,
              `### #2 ${secondLabel} 初稿\n${cardB.finalAnswer || formatPlanText(cardB)}`,
            ].join('\n\n---\n\n'),
          },
        ],
        steps,
        totalDurationMs: Date.now() - startedAt,
      });
    }

    const collabSource = [{
      sourceTitle: `${firstLabel} × ${secondLabel} 共识 (${approvedProposalId})`,
      card: consensusCard,
    }];

    if (!hasExecutors) {
      const baseItem: DeliverableItem = {
        id: 'collab_consensus',
        title: `双模型共识成果（${roundsUsed}/${config.maxRounds} 次审核确认 ${approvedProposalId} · ${firstLabel} × ${secondLabel}）`,
        providerLabel: `${providerName(first.provider)} × ${providerName(second.provider)}`,
        model: `${first.slot.model} × ${second.slot.model}`,
        effort: `${first.slot.effort}/${second.slot.effort}`,
        content: consensusCard.finalAnswer || formatPlanText(consensusCard),
      };
      const post = await applyPostExecQuality([baseItem], collabSource, true);
      return withQualityMeta({
        runId,
        timestamp: Date.now(),
        topology,
        orchestratorEnabled: true,
        decisionMode: 'collaborate',
        executionStrategy: 'none',
        approved: post.approved ?? true,
        factCheckPassed: post.factCheckPassed,
        unifiedEdited: post.unifiedEdited,
        consensusStatus: 'CONSENSUS',
        proposalId: approvedProposalId,
        roundsUsed,
        maxRounds: config.maxRounds,
        deliverables: post.deliverables,
        steps,
        totalDurationMs: Date.now() - startedAt,
      });
    }

    const rawDeliverables = await runExecutorStage(collabSource);
    const post = await applyPostExecQuality(rawDeliverables, collabSource, false);

    return withQualityMeta({
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'collaborate',
      executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
      approved: post.approved ?? true,
      factCheckPassed: post.factCheckPassed,
      unifiedEdited: post.unifiedEdited,
      ...(post.reviewerComment ? { reviewerComment: post.reviewerComment } : {}),
      consensusStatus: 'CONSENSUS',
      proposalId: approvedProposalId,
      roundsUsed,
      maxRounds: config.maxRounds,
      deliverables: post.deliverables,
      steps,
      totalDurationMs: Date.now() - startedAt,
    });
  }

  // Mode C: SUPERVISE (effectiveMaxRounds = 审查者总审核次数预算；开启执行模型时强制最低 2 次以确保 pre-exec 与 post-exec 均不超预算)
  const reviewer = first;
  const worker = second;
  const reviewerLabel = firstLabel;
  const workerLabel = secondLabel;
  const effectiveMaxRounds = hasExecutors
    ? Math.max(MIN_SUPERVISE_EXEC_ROUNDS, config.maxRounds)
    : config.maxRounds;

  let currentDraft = '';
  let lastFixes: string[] = [];
  let approved = false;
  let reviewerComment = '';
  let reviewsUsed = 0;
  const issueLog: string[] = [];
  const repeated = new Map<string, number>();
  function stalled(fixes: string[], phase: string) {
    const key = phase + JSON.stringify([...fixes].sort());
    const count = 1 + (repeated.get(key) ?? 0);
    repeated.set(key, count);
    if (input.repeatLimit && count >= input.repeatLimit) {
      issueLog.push('Repeated review feedback. Stopped early.');
      return true;
    }
    return false;
  }

  const preExecMaxRounds = !hasExecutors
    ? effectiveMaxRounds
    : Math.max(1, effectiveMaxRounds - 1);

  for (let round = 1; round <= preExecMaxRounds; round++) {
    const workerPrompt =
      round === 1
        ? hasExecutors
          ? `${compactTask}\n\n请作为方案产出者提出紧凑的执行方案（≤240字），将接受 ${reviewerLabel} 严格审查。输出 JSON：\n{"stance":"核心方案","plan":["步骤1","步骤2"],"risks":["边界"],"gptSubtasks":["GPT子任务"],"geminiSubtasks":["Gemini子任务"]}`
          : `${compactTask}\n\n请作为主干产出者直接给出完整高质量回答（将由 ${reviewerLabel} 严格审查）。`
        : `${compactTask}\n\n你上一版产出：\n${currentDraft}\n\n审查者（${reviewerLabel}）打回要求：\n- ${lastFixes.join('\n- ')}\n\n请精准针对上述问题修改并给出完整更新版。`;

    const workerRes = await stage('Draft').run(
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

请作为严格审查者（#1）进行第 ${reviewsUsed + 1}/${effectiveMaxRounds} 次审查，审核下面来自 ${workerLabel} 的产出：
---
${currentDraft}
---
请严格检查事实、逻辑漏洞、边界条件和完整性，只输出 JSON（issues 必须为字符串数组）：
${reviewJsonSpec('发现的问题（若PASS必须为空数组 []）', '需要修改的具体要求（PASS 时必须是空数组）')}`;

    const auditRes = await stage('Review plan').run(
      {
        provider: reviewer.provider,
        model: reviewer.slot.model,
        effort: reviewer.slot.effort,
        prompt: auditPrompt,
      },
      readOnlyConfig,
      ceilingConfig,
    );
    reviewsUsed++;
    const verdict = parseVerdict(auditRes.text);
    steps.push({
      stage: 'supervise_gate',
      provider: reviewer.provider,
      model: reviewer.slot.model,
      effort: reviewer.slot.effort,
      role: '审查者 #1',
      round: reviewsUsed,
      durationMs: auditRes.durationMs,
      summary: `${verdict.verdict}: ${verdict.issues.join('；') || '通过'}`,
    });

    if (verdict.verdict === 'PASS') {
      approved = true;
      reviewerComment = verdict.finalSummary || `${reviewerLabel} 第 ${reviewsUsed} 次审查通过`;
      break;
    }
    approved = false;
    lastFixes = verdict.fixes.length > 0 ? verdict.fixes : verdict.issues;
    const roundNote = `第 ${reviewsUsed} 次审查 (${verdict.verdict})：${(verdict.issues.length > 0 ? verdict.issues : lastFixes).join('；')}`;
    issueLog.push(roundNote);
    reviewerComment = `${verdict.verdict === 'INVALID' ? '审查输出无效' : '待修正'}：${lastFixes.join('；')}`;
    if (stalled(lastFixes, 'plan')) break;
  }

  if (!hasExecutors) {
    const finalContent = approved
      ? currentDraft
      : `> ⚠️ 已完成 ${reviewsUsed}/${effectiveMaxRounds} 次审查，审查者 **${reviewerLabel}** 仍未满意，现输出结果并附问题清单：\n>\n${issueLog.map((item) => `> - ${item}`).join('\n')}\n\n---\n\n${currentDraft}`;
    let outDeliverables: DeliverableItem[] = [
      {
        id: 'supervise_result',
        title: approved
          ? `监督审查通过（${reviewsUsed}/${effectiveMaxRounds} 次 · 审查：${reviewerLabel} ｜ 产出：${workerLabel}）`
          : `监督未满意（已完成 ${reviewsUsed}/${effectiveMaxRounds} 次审查 · 附问题报告）`,
        providerLabel: `${reviewerLabel} 监督 ${workerLabel}`,
        model: worker.slot.model,
        effort: worker.slot.effort,
        content: finalContent,
      },
    ];
    let factCheckPassed: boolean | null = approved;
    let unifiedEdited = false;
    if (approved && worker.provider === 'gpt' && qualityPolicy && needsUnifiedEditor(config, qualityPolicy)) {
      const post = await applyPostExecQuality(outDeliverables, [{ sourceTitle: workerLabel, card: parseDecisionCard(currentDraft) }], true);
      outDeliverables = post.deliverables;
      factCheckPassed = post.factCheckPassed ?? true;
      unifiedEdited = post.unifiedEdited;
    }
    return withQualityMeta({
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'supervise',
      executionStrategy: 'none',
      approved,
      factCheckPassed,
      unifiedEdited,
      roundsUsed: reviewsUsed,
      maxRounds: effectiveMaxRounds,
      reviewerComment,
      deliverables: outDeliverables,
      steps,
      totalDurationMs: Date.now() - startedAt,
    });
  }

  // Always halt before execution if pre-execution supervision did not strictly PASS
  if (!approved) {
    return withQualityMeta({
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'supervise',
      executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
      approved: false,
      factCheckPassed: false,
      roundsUsed: reviewsUsed,
      maxRounds: effectiveMaxRounds,
      reviewerComment,
      deliverables: [
        {
          id: 'supervise_precheck_rejected',
          title: `监督预审未通过（已完成 ${reviewsUsed}/${effectiveMaxRounds} 次 · 已阻止进入执行层）`,
          providerLabel: `${reviewerLabel} 监督 ${workerLabel}`,
          model: worker.slot.model,
          effort: worker.slot.effort,
          content: `> ⚠️ 执行前方案审查未通过（已完成 ${reviewsUsed}/${effectiveMaxRounds} 次审查），已阻断执行层。\n>\n${issueLog.map((item) => `> - ${item}`).join('\n')}\n\n---\n\n${currentDraft}`,
        },
      ],
      steps,
      totalDurationMs: Date.now() - startedAt,
    });
  }

  // Pre-exec approved! Strictly spend only remaining budget (effectiveMaxRounds - reviewsUsed >= 1)
  const planCard = parseDecisionCard(currentDraft);
  const postExecMaxRounds = Math.max(1, effectiveMaxRounds - reviewsUsed);
  let execDeliverables: DeliverableItem[] = [];
  let combinedExecBody = '';
  let revisionFeedback: RevisionFeedback | undefined;
  approved = false;

  for (let gateRound = 1; gateRound <= postExecMaxRounds; gateRound++) {
    execDeliverables = await runExecutorStage(
      [{ sourceTitle: workerLabel, card: planCard }],
      revisionFeedback,
    );
    combinedExecBody = execDeliverables
      .map((d) => (execDeliverables.length > 1 ? `## ${d.title}\n\n${d.content}` : d.content))
      .join('\n\n---\n\n');

    const finalGatePrompt = `${compactTask}

以下是执行层根据规划生成的交付件，请作为审查者（#1）进行第 ${reviewsUsed + 1}/${effectiveMaxRounds} 次审查验收：
---
${combinedExecBody}
---
只输出严格 JSON（issues 必须为字符串数组）：
${reviewJsonSpec('遗留问题（若PASS必须为空数组 []）', '修改建议（PASS 时必须是空数组）')}`;

    const gateRes = await stage('Verify output').run(
      {
        provider: reviewer.provider,
        model: reviewer.slot.model,
        effort: reviewer.slot.effort,
        prompt: finalGatePrompt,
      },
      readOnlyConfig,
      ceilingConfig,
    );
    reviewsUsed++;
    const gateVerdict = parseVerdict(gateRes.text);
    steps.push({
      stage: 'supervise_gate',
      provider: reviewer.provider,
      model: reviewer.slot.model,
      effort: reviewer.slot.effort,
      role: '最终交付审查者 #1',
      round: reviewsUsed,
      durationMs: gateRes.durationMs,
      summary: `${gateVerdict.verdict}: ${gateVerdict.issues.join('；') || '终审通过'}`,
    });

    if (gateVerdict.verdict === 'PASS') {
      approved = true;
      reviewerComment = gateVerdict.finalSummary || `${reviewerLabel} 第 ${reviewsUsed} 次终审通过`;
      break;
    }

    approved = false;
    lastFixes = gateVerdict.fixes.length > 0 ? gateVerdict.fixes : gateVerdict.issues;
    const gateNote = `第 ${reviewsUsed} 次终审 (${gateVerdict.verdict})：${(gateVerdict.issues.length > 0 ? gateVerdict.issues : lastFixes).join('；')}`;
    issueLog.push(gateNote);
    reviewerComment = `${gateVerdict.verdict === 'INVALID' ? '终审输出无效' : '终审待修正'}：${lastFixes.join('；')}`;
    if (stalled(lastFixes, 'output')) break;
    revisionFeedback = {
      reviewerLabel,
      previousOutput: combinedExecBody,
      fixes: lastFixes,
      round: gateRound + 1,
    };
  }

  if (!approved) {
    const flagged = execDeliverables.map((d) => ({
      ...d,
      title: `${d.title}（⚠️ 已完成 ${reviewsUsed}/${effectiveMaxRounds} 次审查仍未满意）`,
      content: `> ⚠️ 审核已停止（${reviewsUsed}/${effectiveMaxRounds} 次），审查者 **${reviewerLabel}** 仍未给出 PASS，现输出结果并附问题报告：\n>\n${issueLog.map((item) => `> - ${item}`).join('\n')}\n\n---\n\n${d.content}`,
    }));
    return withQualityMeta({
      runId,
      timestamp: Date.now(),
      topology,
      orchestratorEnabled: true,
      decisionMode: 'supervise',
      executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
      approved: false,
      factCheckPassed: false,
      roundsUsed: reviewsUsed,
      maxRounds: effectiveMaxRounds,
      reviewerComment,
      deliverables: flagged,
      steps,
      totalDurationMs: Date.now() - startedAt,
    });
  }

  const gatedDeliverable: DeliverableItem =
    execDeliverables.length === 1
      ? {
          ...execDeliverables[0],
          title: `${execDeliverables[0].title}（第 ${reviewsUsed}/${effectiveMaxRounds} 次通过 ${reviewerLabel} 终审）`,
        }
      : {
          id: 'supervise_gated_exec',
          title: `终审通过交付（${reviewsUsed}/${effectiveMaxRounds} 次 · 审查：${reviewerLabel}）`,
          providerLabel: execDeliverables.map((d) => d.providerLabel).join(' + '),
          model: execDeliverables.map((d) => d.model).join(' + '),
          effort: execDeliverables.map((d) => d.effort).join('/'),
          content: combinedExecBody,
        };

  const post = await applyPostExecQuality([gatedDeliverable], [{ sourceTitle: workerLabel, card: planCard }], true);

  return withQualityMeta({
    runId,
    timestamp: Date.now(),
    topology,
    orchestratorEnabled: true,
    decisionMode: 'supervise',
    executionStrategy: activeExecutors.length >= 2 ? config.executionStrategy : 'single',
    approved: post.approved ?? true,
    factCheckPassed: post.factCheckPassed ?? true,
    unifiedEdited: post.unifiedEdited,
    roundsUsed: reviewsUsed,
    maxRounds: effectiveMaxRounds,
    reviewerComment,
    deliverables: post.deliverables,
    steps,
    totalDurationMs: Date.now() - startedAt,
  });
}
