import crypto from 'node:crypto';
import {
  AutoRouteDecision,
  DualModeSelection,
  QualityPolicy,
  RelayExecutorReport,
  StructuredReviewVerdict,
  classifyTaskComplexity,
  extractJsonObject,
  isStringArrayStrict,
  needsUnifiedEditor,
  normalizeQualityPolicy,
  parseConsistencyCheck,
  parseRelayExecutorReport,
  parseRelayPlannerAction,
  parseStructuredReviewVerdict,
  selectDualModeFromPrompt,
} from './quality.js';
import { ModelRunner } from './runners.js';
import {
  ConsensusStatus,
  DeliverableItem,
  ExecutionStepTrace,
  ModelSlot,
  OrchestrationResult,
  OrchestratorConfig,
  ProviderId,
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
  drainInterjections?: () => string[];
  maxRelayCycles?: number;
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

export interface CollaborateReviewResult {
  valid: boolean;
  agreed: boolean;
  proposalId: string;
  edits: string[];
  requiredChanges: string[];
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
      plan: compact ? [compact] : [],
      risks: [],
      gptSubtasks: [],
      geminiSubtasks: [],
      finalAnswer: raw.trim(),
    };
  }
  return {
    stance:
      typeof obj.stance === 'string'
        ? obj.stance.trim()
        : typeof obj.summary === 'string'
          ? obj.summary.trim()
          : '',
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

  const suppliedPlan =
    obj.mergedPlan !== undefined
      ? toStringArray(obj.mergedPlan)
      : obj.plan !== undefined
        ? toStringArray(obj.plan)
        : null;
  const planChanged =
    suppliedPlan !== null && JSON.stringify(suppliedPlan) !== JSON.stringify(expectedPlan);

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

interface RelayLedger {
  completed: string[];
  lastPlan: string[];
  lastDeliverable: string;
  lastReport?: RelayExecutorReport;
  userNotes: string[];
}

const FULL_REVIEW_CHAR_LIMIT = 32_000;

export async function runOrchestration(input: OrchestrateInput): Promise<OrchestrationResult> {
  const startedAt = Date.now();
  const { task, contextBrief, runner } = input;
  const qualityPolicy = input.quality ? normalizeQualityPolicy(input.quality) : null;
  let config = input.config;
  let autoRouteDecision: AutoRouteDecision | undefined;
  const maxCycles = Math.max(1, input.maxRelayCycles ?? 20);
  const repeatLimit = input.repeatLimit ?? 3;

  if (qualityPolicy?.autoRoute === 'smart' && config.orchestratorEnabled) {
    const routed = classifyTaskComplexity(task, contextBrief, config);
    if (routed.tier === 'simple') {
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
  let totalRelayTurns = 0;
  let interjectionsApplied = 0;
  const sharedUserNotes: string[] = [];
  const pullNotesFor = (cursor: { i: number }): string[] => {
    const fresh = input.drainInterjections?.() ?? [];
    if (fresh.length > 0) {
      interjectionsApplied += fresh.length;
      sharedUserNotes.push(...fresh);
    }
    const slice = sharedUserNotes.slice(cursor.i);
    cursor.i = sharedUserNotes.length;
    return slice;
  };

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

  const withQualityMeta = (res: OrchestrationResult): OrchestrationResult => {
    const lateUnapplied = input.drainInterjections?.() ?? [];
    const warnings = [...(res.warnings ?? []), ...runWarnings];
    if (lateUnapplied.length > 0) {
      warnings.push(
        `${lateUnapplied.length} late interjection(s) arrived during finalization and were not applied: ${lateUnapplied.map((s) => s.slice(0, 80)).join(' | ')}`,
      );
    }
    return {
      ...res,
      ...(totalRelayTurns > 0 ? { relayTurns: totalRelayTurns } : {}),
      ...(interjectionsApplied > 0 ? { interjectionsApplied } : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(advisorySet.size ? { advisories: [...advisorySet] } : {}),
      ...(autoRouteDecision ? { autoRouteDecision } : {}),
      ...(qualityPolicy ? { qualityStats } : {}),
    };
  };

  // Circuit breaker tracker for identical blockers / rejections
  const makeBreaker = (limit: number) => {
    const seen = new Map<string, number>();
    return (key: string): boolean => {
      if (limit <= 0) return false;
      const normalized = key.trim().toLowerCase().slice(0, 300);
      const count = 1 + (seen.get(normalized) ?? 0);
      seen.set(normalized, count);
      return count >= limit;
    };
  };

  // Branch 1: Normal single-model mode
  if (!config.orchestratorEnabled) {
    const { provider, model, effort } = config.normal;
    const res = await stage('Direct').run(
      { provider, model, effort, prompt: compactTask },
      ceilingConfig,
      ceilingConfig,
    );
    steps.push({
      stage: 'normal',
      provider,
      model,
      effort,
      role: 'Single Model',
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

  /**
   * Reusable 1-Planner <-> 1-Executor Native Relay Engine.
   * No fixed round cap: planner and executor hand back dynamically until DONE, NEED_USER, or safety fuse.
   */
  const runRelayPair = async (opts: {
    planner: ModelSlot;
    executor: ModelSlot;
    stagePrefix: string;
    execConfig: OrchestratorConfig;
    initialDeliverable?: string;
    initialFeedback?: string[];
    extraInstructions?: string;
    noteCursor?: { i: number };
  }): Promise<{
    status: 'DONE' | 'NEED_USER' | 'STALLED';
    deliverable: string;
    question?: string;
    reason?: string;
    turns: number;
  }> => {
    const pLabel = modelLabel(opts.planner.provider, opts.planner.model);
    const eLabel = modelLabel(opts.executor.provider, opts.executor.model);
    const cursor = opts.noteCursor ?? { i: 0 };
    const ledger: RelayLedger = {
      completed: [],
      lastPlan: [],
      lastDeliverable: opts.initialDeliverable ?? '',
      userNotes: [],
    };
    const isStalled = makeBreaker(repeatLimit);
    let turns = 0;
    let invalidCount = 0;
    let lastInvalidNote = '';
    let truncatedWarned = false;

    for (let cycle = 1; cycle <= maxCycles; cycle++) {
      const freshNotes = pullNotesFor(cursor);
      if (freshNotes.length > 0) ledger.userNotes.push(...freshNotes);

      const statusContext: string[] = [];
      if (ledger.completed.length > 0) {
        statusContext.push(`Completed checkpoints:\n- ${ledger.completed.slice(-6).join('\n- ')}`);
      }
      if (ledger.lastReport) {
        const rep = ledger.lastReport;
        statusContext.push(
          `Executor (${eLabel}) returned status=${rep.status}` +
            (rep.blocker ? `\nBlocker: ${rep.blocker}` : '') +
            (rep.decisionNeeded ? `\nDecision needed from Planner: ${rep.decisionNeeded}` : ''),
        );
      }
      if (ledger.lastDeliverable) {
        if (ledger.lastDeliverable.length > FULL_REVIEW_CHAR_LIMIT && !truncatedWarned) {
          truncatedWarned = true;
          runWarnings.push(
            `${opts.stagePrefix} deliverable exceeded 32,000 chars during planner review; middle section was excerpted.`,
          );
        }
        statusContext.push(
          `Current executor output:\n---\n${buildReworkExcerpt(ledger.lastDeliverable, opts.initialFeedback ?? [], FULL_REVIEW_CHAR_LIMIT)}\n---`,
        );
      }
      if (opts.initialFeedback && opts.initialFeedback.length > 0 && cycle === 1) {
        statusContext.push(`Supervisor / reviewer feedback to address:\n- ${opts.initialFeedback.join('\n- ')}`);
      }
      if (ledger.userNotes.length > 0) {
        statusContext.push(`Mid-run user instructions:\n- ${ledger.userNotes.join('\n- ')}`);
      }

      const plannerPrompt = `${compactTask}

Role: Planner (${pLabel}) coordinating Executor (${eLabel}) in a dynamic relay loop (turn ${cycle}).
${opts.extraInstructions ? `Additional context:\n${opts.extraInstructions}\n` : ''}${statusContext.length > 0 ? `\n${statusContext.join('\n\n')}\n` : ''}
${invalidCount > 0 ? `\n⚠️ ${lastInvalidNote || 'Previous response was not valid JSON.'} Return STRICT JSON only.\n` : ''}Rules:
- Unless no execution work is needed at all, issue action="EXECUTE" to delegate execution or revision to ${eLabel}.
- If ${eLabel} returned HANDBACK requesting a decision, make the decision and issue updated EXECUTE instructions.
- Only issue action="DONE" after verifying the final deliverable completely satisfies the task (put the final user-ready answer in "finalAnswer", or leave blank to accept Current executor output verbatim).
- Only issue action="NEED_USER" if blocked on user preference/credentials.

Output strict JSON only:
{"action":"EXECUTE | DONE | NEED_USER","plan":["step 1"],"acceptanceCriteria":["check 1"],"instructionForExecutor":"concrete directive for ${eLabel}","finalAnswer":"optional complete response when DONE","questionForUser":"question if NEED_USER"}`;

      const planRes = await stage(`${opts.stagePrefix} plan`).run(
        {
          provider: opts.planner.provider,
          model: opts.planner.model,
          effort: opts.planner.effort,
          prompt: plannerPrompt,
        },
        readOnlyConfig,
        ceilingConfig,
      );
      turns++;
      totalRelayTurns++;
      const action = parseRelayPlannerAction(planRes.text);
      steps.push({
        stage: 'decision',
        provider: opts.planner.provider,
        model: opts.planner.model,
        effort: opts.planner.effort,
        role: `${opts.stagePrefix} Planner (${pLabel})`,
        round: cycle,
        durationMs: planRes.durationMs,
        summary: `${action.action}: ${(action.instructionForExecutor || action.finalAnswer || action.error || '').slice(0, 90)}`,
      });

      if (!action.valid || action.action === 'INVALID') {
        invalidCount++;
        lastInvalidNote = action.error || 'Previous response was not valid JSON.';
        if (invalidCount >= 2 || isStalled(`invalid:${action.error ?? 'json'}`)) {
          return {
            status: 'STALLED',
            deliverable: ledger.lastDeliverable || planRes.text,
            reason: action.error || 'Planner repeatedly failed JSON protocol.',
            turns,
          };
        }
        continue;
      }

      if (action.action === 'DONE') {
        const hasSubstantiveDone = Boolean(
          (action.finalAnswer && action.finalAnswer.trim().length > 0) ||
            ledger.lastDeliverable.trim().length > 0,
        );
        if (!hasSubstantiveDone) {
          invalidCount++;
          lastInvalidNote = 'Previous DONE had no finalAnswer and no executor output; issue EXECUTE or provide non-empty finalAnswer.';
          if (invalidCount >= 2 || isStalled('empty-done')) {
            return {
              status: 'STALLED',
              deliverable: '',
              reason: 'Planner returned DONE with empty deliverable.',
              turns,
            };
          }
          continue;
        }
        invalidCount = 0;
        const candidateDone = (action.finalAnswer && action.finalAnswer.trim()) || ledger.lastDeliverable;
        const finalNotes = pullNotesFor(cursor);
        if (finalNotes.length > 0) {
          ledger.userNotes.push(...finalNotes);
          if (!ledger.lastDeliverable) ledger.lastDeliverable = candidateDone;
          continue;
        }
        return { status: 'DONE', deliverable: candidateDone, turns };
      }
      invalidCount = 0;
      lastInvalidNote = '';
      if (action.action === 'NEED_USER') {
        return {
          status: 'NEED_USER',
          deliverable: ledger.lastDeliverable,
          question: action.questionForUser,
          turns,
        };
      }

      // Check mid-run user interjection before handing off to executor
      const midNotes = pullNotesFor(cursor);
      if (midNotes.length > 0) {
        ledger.userNotes.push(...midNotes);
        continue;
      }

      ledger.lastPlan = action.plan;
      const execPrompt = `${compactTask}

Assigned by Planner (${pLabel}, relay turn ${cycle}):
${action.plan.length > 0 ? `Plan:\n- ${action.plan.join('\n- ')}\n` : ''}${action.acceptanceCriteria.length > 0 ? `Acceptance criteria:\n- ${action.acceptanceCriteria.join('\n- ')}\n` : ''}Instruction:
${action.instructionForExecutor}
${ledger.lastDeliverable ? `\nPrevious deliverable draft (revise/continue as instructed):\n${buildReworkExcerpt(ledger.lastDeliverable, [], 3000)}` : ''}
${ledger.userNotes.length > 0 ? `\nUser interjection notes:\n- ${ledger.userNotes.join('\n- ')}` : ''}

Execution relay protocol:
- Deliver your full result (Markdown/code) normally.
- If you hit an unexpected design fork, missing assumption, or repeated failure and need Planner (${pLabel}) to decide before continuing, stop early and append this trailer with status="HANDBACK".
- If complete, append this trailer with status="DONE":
<<<BIMO_HANDOFF>>>{"status":"DONE | HANDBACK | CHECKPOINT","completed":["item"],"blocker":"","decisionNeeded":"","summary":"brief summary"}<<<END_BIMO_HANDOFF>>>`;

      const execRes = await stage(`${opts.stagePrefix} execute`).run(
        {
          provider: opts.executor.provider,
          model: opts.executor.model,
          effort: opts.executor.effort,
          prompt: execPrompt,
        },
        opts.execConfig,
        ceilingConfig,
      );
      turns++;
      totalRelayTurns++;
      const report = parseRelayExecutorReport(execRes.text);
      ledger.lastReport = report;
      if (report.deliverable) ledger.lastDeliverable = report.deliverable;
      if (report.completed.length > 0) ledger.completed.push(...report.completed);

      steps.push({
        stage: 'execution',
        provider: opts.executor.provider,
        model: opts.executor.model,
        effort: opts.executor.effort,
        role: `${opts.stagePrefix} Executor (${eLabel})`,
        round: cycle,
        durationMs: execRes.durationMs,
        summary: `${report.status}: ${report.summary.slice(0, 90)}`,
      });

      if (report.status === 'HANDBACK') {
        const key = report.decisionNeeded || report.blocker || report.summary;
        if (isStalled(`handback:${key}`)) {
          runWarnings.push(`Circuit breaker stopped repeated executor handback (${eLabel}).`);
          return {
            status: 'STALLED',
            deliverable: ledger.lastDeliverable,
            reason: `Repeated executor handback: ${key}`,
            turns,
          };
        }
      }
    }

    runWarnings.push(`Safety relay cycle limit (${maxCycles}) reached before DONE.`);
    return {
      status: 'STALLED',
      deliverable: ledger.lastDeliverable,
      reason: `Safety relay cycle cap (${maxCycles}) reached.`,
      turns,
    };
  };

  /**
   * Optional Unified Editor (Gemini) + Fact Consistency Gate (GPT) when multi-provider merge applies.
   */
  const maybeUnifyDeliverable = async (
    item: DeliverableItem,
    effectiveMode: 'collaborate' | 'supervise',
  ): Promise<{ item: DeliverableItem; unifiedEdited: boolean; factCheckPassed: boolean | undefined }> => {
    if (!qualityPolicy || !needsUnifiedEditor(config, qualityPolicy, effectiveMode)) {
      return { item, unifiedEdited: false, factCheckPassed: undefined };
    }
    const candidates: ModelSlot[] =
      effectiveMode === 'supervise'
        ? [
            config.dualOrchestrator.supervise.planner,
            config.dualOrchestrator.supervise.supervisor,
            config.dualOrchestrator.supervise.executor,
          ]
        : [
            config.dualOrchestrator.collaborate.decisionB,
            config.dualOrchestrator.collaborate.decisionA,
            config.dualOrchestrator.collaborate.executor,
          ];
    const gSlot =
      candidates.find((s) => s.provider === 'gemini') ??
      { provider: 'gemini' as const, model: 'Gemini 4 Neon', effort: 'high' };
    const gptSlot =
      candidates.find((s) => s.provider === 'gpt') ??
      { provider: 'gpt' as const, model: 'gpt-6.3-astra', effort: 'high' };

    const preEditContent = item.content;
    let repairNote = '';
    for (let pass = 1; pass <= (qualityPolicy.factVerification ? 2 : 1); pass++) {
      const unifyPrompt = `${compactTask}

请作为最终统一编辑，将已验证交付内容润色为简洁、清晰、去套话的单一最终正本，严格保留所有已核实事实、数字、边界条件与风险，绝不夸大：
${repairNote ? `\n⚠️ 上一版编辑存在事实一致性偏差，必须修正：\n${repairNote}\n` : ''}
---
${preEditContent}
---`;
      const editRes = await stage('Unify output').run(
        { provider: gSlot.provider, model: gSlot.model, effort: gSlot.effort, prompt: unifyPrompt },
        readOnlyConfig,
        ceilingConfig,
      );
      steps.push({
        stage: 'execution',
        provider: gSlot.provider,
        model: gSlot.model,
        effort: gSlot.effort,
        role: pass === 1 ? 'Unified Editor' : 'Consistency Repair Edit',
        round: pass,
        durationMs: editRes.durationMs,
        summary: editRes.text.slice(0, 120),
      });

      if (!qualityPolicy.factVerification) {
        return {
          item: { ...item, content: editRes.text },
          unifiedEdited: true,
          factCheckPassed: undefined,
        };
      }

      const verifyConsPrompt = `Compare the verified pre-edit content and the edited unified output for dropped facts, newly added exaggerations, or contradictions.

=== Pre-Edit ===
${preEditContent}

=== Edited ===
${editRes.text}

Output strict JSON only:
{"consistent":true,"droppedFacts":[],"addedExaggerations":[],"contradictions":[],"fixes":[]}`;
      const consRes = await stage('Verify consistency').run(
        { provider: gptSlot.provider, model: gptSlot.model, effort: gptSlot.effort, prompt: verifyConsPrompt },
        readOnlyConfig,
        ceilingConfig,
      );
      const check = parseConsistencyCheck(consRes.text);
      steps.push({
        stage: 'supervise_gate',
        provider: gptSlot.provider,
        model: gptSlot.model,
        effort: gptSlot.effort,
        role: 'Fact Consistency Gate',
        round: pass,
        durationMs: consRes.durationMs,
        summary: check.consistent
          ? 'consistent=true'
          : `consistent=false: ${[...check.droppedFacts, ...check.addedExaggerations, ...check.contradictions].join('; ')}`,
      });

      if (check.consistent) {
        qualityStats.consistencyPassed = true;
        if (pass === 2) qualityStats.consistencyRepaired = true;
        return {
          item: { ...item, content: editRes.text },
          unifiedEdited: true,
          factCheckPassed: true,
        };
      }
      if (pass === 1) {
        qualityStats.exaggerationsCaught += check.addedExaggerations.length;
        repairNote = [
          ...check.droppedFacts.map((s) => `Dropped fact: ${s}`),
          ...check.addedExaggerations.map((s) => `Added exaggeration: ${s}`),
          ...check.contradictions.map((s) => `Contradiction: ${s}`),
          ...check.fixes,
        ].join('\n- ');
      } else {
        qualityStats.consistencyPassed = false;
        runWarnings.push('Unified edit failed fact-consistency check; returned verified pre-edit deliverable.');
      }
    }
    return { item, unifiedEdited: false, factCheckPassed: undefined };
  };

  // Branch 2: Single Orchestrator (1 Planner <-> 1 Executor, any model calls any model, unbounded relay)
  if (config.orchestratorTopology === 'single') {
    const pair = config.singleOrchestrator;
    const pLabel = modelLabel(pair.planner.provider, pair.planner.model);
    const eLabel = modelLabel(pair.executor.provider, pair.executor.model);

    const relay = await runRelayPair({
      planner: pair.planner,
      executor: pair.executor,
      stagePrefix: 'Relay',
      execConfig: ceilingConfig,
    });

    const title =
      relay.status === 'DONE'
        ? `${pLabel} ↔ ${eLabel}（已完成）`
        : relay.status === 'NEED_USER'
          ? `${pLabel} 请求用户确认`
          : `${pLabel} ↔ ${eLabel}（已熔断中止）`;

    const content =
      relay.status === 'NEED_USER'
        ? `> ❓ **需要你补充决策**：${relay.question}\n\n${relay.deliverable ? `---\n\n${relay.deliverable}` : ''}`
        : relay.status === 'STALLED'
          ? `> ⚠️ 接力中止：${relay.reason}\n\n${relay.deliverable}`
          : relay.deliverable;

    return withQualityMeta({
      runId,
      timestamp: Date.now(),
      topology: getTopologyTag(config),
      orchestratorEnabled: true,
      decisionMode: 'single',
      executionStrategy: 'single',
      approved: relay.status === 'DONE',
      reviewerComment: relay.reason,
      ...(relay.status === 'NEED_USER' && relay.question ? { needsUserInput: { question: relay.question } } : {}),
      deliverables: [
        {
          id: 'single_relay',
          title,
          providerLabel: `${providerName(pair.planner.provider)} → ${providerName(pair.executor.provider)}`,
          model: `${pair.planner.model} → ${pair.executor.model}`,
          effort: `${pair.planner.effort}/${pair.executor.effort}`,
          content,
        },
      ],
      steps,
      totalDurationMs: Date.now() - startedAt,
    });
  }

  // Branch 3: Dual Orchestrator (auto / collaborate / compare / supervise)
  const dualPick: DualModeSelection = selectDualModeFromPrompt(task, contextBrief, config);
  const selectedDualMode = dualPick;

  // 3B: Compare (A<->a vs B<->b completely isolated, unbounded)
  if (dualPick.mode === 'compare') {
    const cmp = config.dualOrchestrator.compare;
    const writableWorkspace = isWritablePermission(ceilingConfig.permissions);
    const branchExecConfig = writableWorkspace ? readOnlyConfig : ceilingConfig;
    if (writableWorkspace) {
      runWarnings.push('Compare ran both branches in read-only isolation to avoid workspace file conflicts.');
    }

    const cursorA = { i: 0 };
    const cursorB = { i: 0 };
    const [resA, resB] = await Promise.all([
      runRelayPair({
        planner: cmp.branchA.planner,
        executor: cmp.branchA.executor,
        stagePrefix: 'Branch A',
        execConfig: branchExecConfig,
        noteCursor: cursorA,
      }),
      runRelayPair({
        planner: cmp.branchB.planner,
        executor: cmp.branchB.executor,
        stagePrefix: 'Branch B',
        execConfig: branchExecConfig,
        noteCursor: cursorB,
      }),
    ]);
    if (cursorA.i < sharedUserNotes.length || cursorB.i < sharedUserNotes.length) {
      runWarnings.push('A mid-run interjection arrived after one Compare branch finished and was only applied to the still-running branch.');
    }

    const titleA = `Branch A · ${modelLabel(cmp.branchA.planner.provider, cmp.branchA.planner.model)} ↔ ${modelLabel(cmp.branchA.executor.provider, cmp.branchA.executor.model)}`;
    const titleB = `Branch B · ${modelLabel(cmp.branchB.planner.provider, cmp.branchB.planner.model)} ↔ ${modelLabel(cmp.branchB.executor.provider, cmp.branchB.executor.model)}`;

    return withQualityMeta({
      runId,
      timestamp: Date.now(),
      topology: 'Dual · Compare (1→1×2)',
      orchestratorEnabled: true,
      decisionMode: 'compare',
      executionStrategy: 'compare',
      selectedDualMode,
      approved: resA.status === 'DONE' && resB.status === 'DONE',
      deliverables: [
        {
          id: 'compare_branch_a',
          title: titleA,
          providerLabel: `${providerName(cmp.branchA.planner.provider)}→${providerName(cmp.branchA.executor.provider)}`,
          model: `${cmp.branchA.planner.model}→${cmp.branchA.executor.model}`,
          effort: `${cmp.branchA.planner.effort}/${cmp.branchA.executor.effort}`,
          content: resA.status === 'DONE' ? resA.deliverable : `> ⚠️ ${resA.reason || resA.question || resA.status}\n\n${resA.deliverable}`,
        },
        {
          id: 'compare_branch_b',
          title: titleB,
          providerLabel: `${providerName(cmp.branchB.planner.provider)}→${providerName(cmp.branchB.executor.provider)}`,
          model: `${cmp.branchB.planner.model}→${cmp.branchB.executor.model}`,
          effort: `${cmp.branchB.planner.effort}/${cmp.branchB.executor.effort}`,
          content: resB.status === 'DONE' ? resB.deliverable : `> ⚠️ ${resB.reason || resB.question || resB.status}\n\n${resB.deliverable}`,
        },
      ],
      steps,
      totalDurationMs: Date.now() - startedAt,
    });
  }

  // 3C: Supervise (A supervises B<->b, unbounded until A passes or safety breaker stops)
  if (dualPick.mode === 'supervise') {
    const sup = config.dualOrchestrator.supervise;
    const supLabel = modelLabel(sup.supervisor.provider, sup.supervisor.model);
    const planLabel = modelLabel(sup.planner.provider, sup.planner.model);
    const execLabel = modelLabel(sup.executor.provider, sup.executor.model);

    const isGateStalled = makeBreaker(repeatLimit);
    const supCursor = { i: 0 };
    const gateCursor = { i: 0 };
    const supUserNotes: string[] = [];
    const issueLog: string[] = [];
    let feedback: string[] | undefined;
    let lastDeliverable = '';
    let reviewerComment = '';
    let gateCount = 0;
    let approved = false;

    for (let cycle = 1; cycle <= maxCycles; cycle++) {
      const workerRelay = await runRelayPair({
        planner: sup.planner,
        executor: sup.executor,
        stagePrefix: 'Worker',
        execConfig: ceilingConfig,
        initialDeliverable: lastDeliverable || undefined,
        initialFeedback: feedback,
        noteCursor: supCursor,
      });
      if (workerRelay.deliverable) lastDeliverable = workerRelay.deliverable;

      if (workerRelay.status !== 'DONE') {
        return withQualityMeta({
          runId,
          timestamp: Date.now(),
          topology: 'Dual · Supervise (A 👁 B→b)',
          orchestratorEnabled: true,
          decisionMode: 'supervise',
          executionStrategy: 'single',
          selectedDualMode,
          approved: false,
          factCheckPassed: false,
          roundsUsed: gateCount,
          reviewerComment: workerRelay.reason || workerRelay.question,
          ...(workerRelay.status === 'NEED_USER' && workerRelay.question
            ? { needsUserInput: { question: workerRelay.question } }
            : {}),
          deliverables: [
            {
              id: 'supervise_worker_stopped',
              title: `${supLabel} 👁 ${planLabel}→${execLabel}（Worker 中止）`,
              providerLabel: `${supLabel} 监督 ${planLabel}→${execLabel}`,
              model: `${sup.planner.model}→${sup.executor.model}`,
              effort: `${sup.planner.effort}/${sup.executor.effort}`,
              content:
                workerRelay.status === 'NEED_USER'
                  ? `> ❓ Worker 请求用户确认：${workerRelay.question}\n\n${lastDeliverable}`
                  : `> ⚠️ Worker 接力中止：${workerRelay.reason}\n\n${lastDeliverable}`,
            },
          ],
          steps,
          totalDurationMs: Date.now() - startedAt,
        });
      }

      const freshNotes = pullNotesFor(gateCursor);
      if (freshNotes.length > 0) supUserNotes.push(...freshNotes);
      const noteBlock = supUserNotes.length > 0 ? `\nMid-run user notes:\n- ${supUserNotes.join('\n- ')}\n` : '';
      const gatePrompt = `${compactTask}
${noteBlock}
请作为监督审查者（${supLabel}）进行第 ${cycle} 次成品验收，审核 ${planLabel} ↔ ${execLabel} 提交的完成件：
---
${lastDeliverable}
---
严格检查事实错误、逻辑漏洞、边界条件、夸大断言与需求完整性。只输出严格 JSON：
${reviewJsonSpec('阻塞问题（PASS且无阻塞则[]）', '修改要求（PASS时[]）')}`;

      const gateRes = await stage('Supervise gate').run(
        {
          provider: sup.supervisor.provider,
          model: sup.supervisor.model,
          effort: sup.supervisor.effort,
          prompt: gatePrompt,
        },
        readOnlyConfig,
        ceilingConfig,
      );
      gateCount++;
      const verdict = parseVerdict(gateRes.text);
      steps.push({
        stage: 'supervise_gate',
        provider: sup.supervisor.provider,
        model: sup.supervisor.model,
        effort: sup.supervisor.effort,
        role: `Supervisor (${supLabel})`,
        round: gateCount,
        durationMs: gateRes.durationMs,
        summary: `${verdict.verdict}: ${verdict.issues.join('；') || 'PASS'}`,
      });

      if (verdict.verdict === 'PASS') {
        const lateNotes = pullNotesFor(gateCursor);
        if (lateNotes.length > 0) {
          supUserNotes.push(...lateNotes);
          feedback = lateNotes.map((n) => `Apply mid-run user instruction: ${n}`);
          issueLog.push(`第 ${gateCount} 次验收前收到中途插话，已退回 Worker 应用：${lateNotes.join('；')}`);
          continue;
        }
        approved = true;
        reviewerComment = verdict.finalSummary || `${supLabel} 第 ${gateCount} 次验收通过`;
        break;
      }

      feedback = verdict.fixes.length > 0 ? verdict.fixes : verdict.issues;
      issueLog.push(`第 ${gateCount} 次审查 (${verdict.verdict})：${(verdict.issues.length ? verdict.issues : feedback).join('；')}`);
      reviewerComment = feedback.join('；');

      if (isGateStalled(`gate:${JSON.stringify([...feedback].sort())}`)) {
        runWarnings.push('Repeated identical supervisor feedback stopped loop early.');
        break;
      }
    }

    let outItem: DeliverableItem = {
      id: 'supervise_result',
      title: approved
        ? `监督通过（${gateCount} 次验收 · ${supLabel} 👁 ${planLabel}→${execLabel}）`
        : `监督未通过（已完成 ${gateCount} 次审查 · 附问题报告）`,
      providerLabel: `${supLabel} 监督 ${planLabel}→${execLabel}`,
      model: `${sup.planner.model}→${sup.executor.model}`,
      effort: `${sup.planner.effort}/${sup.executor.effort}`,
      content: approved
        ? lastDeliverable
        : `> ⚠️ 审核已停止（已完成 ${gateCount} 次验收），审查者 **${supLabel}** 未给出 PASS：\n>\n${issueLog.map((i) => `> - ${i}`).join('\n')}\n\n---\n\n${lastDeliverable}`,
    };

    let unifiedEdited = false;
    let factCheckPassed: boolean | undefined =
      qualityPolicy?.factVerification === true ? approved : undefined;
    if (approved) {
      const unified = await maybeUnifyDeliverable(outItem, 'supervise');
      outItem = unified.item;
      unifiedEdited = unified.unifiedEdited;
      if (unified.factCheckPassed !== undefined) {
        factCheckPassed = unified.factCheckPassed;
      }
    }

    return withQualityMeta({
      runId,
      timestamp: Date.now(),
      topology: 'Dual · Supervise (A 👁 B→b)',
      orchestratorEnabled: true,
      decisionMode: 'supervise',
      executionStrategy: 'single',
      selectedDualMode,
      approved,
      factCheckPassed,
      unifiedEdited,
      roundsUsed: gateCount,
      reviewerComment,
      deliverables: [outItem],
      steps,
      totalDurationMs: Date.now() - startedAt,
    });
  }

  // 3A: Collaborate (A + B jointly plan <-> C single executor, unbounded)
  const col = config.dualOrchestrator.collaborate;
  const labelA = modelLabel(col.decisionA.provider, col.decisionA.model);
  const labelB = modelLabel(col.decisionB.provider, col.decisionB.model);
  const labelC = modelLabel(col.executor.provider, col.executor.model);

  const jointAgreeBreaker = makeBreaker(repeatLimit);
  const collabCursor = { i: 0 };
  const collabUserNotes: string[] = [];
  let consensusStatus: ConsensusStatus = 'DISAGREEMENT';
  let approvedProposalId = '';
  let consensusCard: DecisionCard = { stance: '', plan: [], risks: [], gptSubtasks: [], geminiSubtasks: [] };
  let lastDeliverable = '';
  let lastExecReport: RelayExecutorReport | undefined;
  let jointCycles = 0;
  let agreedAndFinal = false;
  let finalReviewRan = false;
  let reviewTruncated = false;

  for (let outer = 1; outer <= maxCycles; outer++) {
    const notesBefore = pullNotesFor(collabCursor);
    if (notesBefore.length > 0) collabUserNotes.push(...notesBefore);

    const isVerifyPhase = Boolean(lastExecReport && lastExecReport.status === 'DONE');
    if (isVerifyPhase && lastDeliverable.length > FULL_REVIEW_CHAR_LIMIT && !reviewTruncated) {
      reviewTruncated = true;
      runWarnings.push('Deliverable exceeded 32,000 chars during Collaborate review; middle section was excerpted.');
    }
    const execContext = lastExecReport
      ? `\nExecutor (${labelC}) last status=${lastExecReport.status}` +
        (lastExecReport.decisionNeeded ? `\nDecision requested by C: ${lastExecReport.decisionNeeded}` : '') +
        (lastExecReport.blocker ? `\nBlocker reported by C: ${lastExecReport.blocker}` : '') +
        (lastDeliverable ? `\nExecutor deliverable:\n---\n${buildReworkExcerpt(lastDeliverable, [], FULL_REVIEW_CHAR_LIMIT)}\n---` : '')
      : '';
    const notesBlock = collabUserNotes.length > 0 ? `\nMid-run user notes:\n- ${collabUserNotes.join('\n- ')}` : '';

    const promptDraft = `${compactTask}${execContext}${notesBlock}

${
  isVerifyPhase
    ? `Executor (${labelC}) finished execution. Propose your compact JSON assessment (set finalAnswer ONLY if deliverable is verified complete and ready to deliver to the user, otherwise put fix steps in "plan" for ${labelC}):`
    : `Collaborate with your peer to plan/decide for Executor (${labelC}). Output compact JSON card (<= 220 chars):`
}
{"stance":"核心判断","plan":["执行要点"],"risks":["关键边界"],"gptSubtasks":["对${labelC}的具体指令"]${isVerifyPhase ? ',"finalAnswer":"若验收通过则填写交付终稿摘要或留空代表直接采用执行件"' : ''}}`;

    const [dA, dB] = await Promise.all([
      stage('Joint plan').run(
        { provider: col.decisionA.provider, model: col.decisionA.model, effort: col.decisionA.effort, prompt: promptDraft },
        readOnlyConfig,
        ceilingConfig,
      ),
      stage('Joint plan').run(
        { provider: col.decisionB.provider, model: col.decisionB.model, effort: col.decisionB.effort, prompt: promptDraft },
        readOnlyConfig,
        ceilingConfig,
      ),
    ]);
    const cardA = parseDecisionCard(dA.text);
    const cardB = parseDecisionCard(dB.text);
    steps.push(
      {
        stage: 'decision',
        provider: col.decisionA.provider,
        model: col.decisionA.model,
        effort: col.decisionA.effort,
        role: `Collaborate #A (${labelA})`,
        round: outer,
        durationMs: dA.durationMs,
        summary: cardA.stance || dA.text.slice(0, 90),
      },
      {
        stage: 'decision',
        provider: col.decisionB.provider,
        model: col.decisionB.model,
        effort: col.decisionB.effort,
        role: `Collaborate #B (${labelB})`,
        round: outer,
        durationMs: dB.durationMs,
        summary: cardB.stance || dB.text.slice(0, 90),
      },
    );

    const revLog: string[] = [];
    let cycleAgreed = false;
    let cycleInvalid = false;
    let approvedCandidateFlag: boolean | undefined;

    for (let jCycle = 1; jCycle <= maxCycles; jCycle++) {
      jointCycles++;
      const synthSlot = jCycle % 2 === 1 ? col.decisionA : col.decisionB;
      const synthPrompt = `${compactTask}${execContext}${notesBlock}

整合以下双方方案${revLog.length ? '与互审反馈' : ''}为单一候选方案 V${outer}.${jCycle}，严格输出非空 JSON：
- #A (${labelA}): ${JSON.stringify(cardA)}
- #B (${labelB}): ${JSON.stringify(cardB)}
${revLog.length ? `- Feedback:\n${revLog.slice(-3).join('\n')}` : ''}

Output strict JSON:
{"stance":"统一结论","plan":["指令/步骤"],"risks":["边界"],"gptSubtasks":["给${labelC}的具体指示"]${isVerifyPhase ? ',"approved":true,"finalAnswer":"若验收通过可填最终交付文本或ACCEPT，未通过则设approved为false并在plan写修改要求"' : ''}}`;

      const synthRes = await stage('Synthesize').run(
        { provider: synthSlot.provider, model: synthSlot.model, effort: synthSlot.effort, prompt: synthPrompt },
        readOnlyConfig,
        ceilingConfig,
      );
      const draftObj = extractJsonObject<Record<string, unknown>>(synthRes.text);
      const candidateApproved = isVerifyPhase && typeof draftObj?.approved === 'boolean' ? draftObj.approved : undefined;
      const candidate = parseDecisionCard(synthRes.text);
      if (isVerifyPhase && candidateApproved === true && !hasSubstantiveProposal(candidate)) {
        candidate.finalAnswer = 'ACCEPT';
      }
      const proposalId = computeProposalId(candidate);
      steps.push({
        stage: 'decision',
        provider: synthSlot.provider,
        model: synthSlot.model,
        effort: synthSlot.effort,
        role: `Joint Candidate (${modelLabel(synthSlot.provider, synthSlot.model)})`,
        round: outer,
        durationMs: synthRes.durationMs,
        summary: `${proposalId}: ${candidate.stance || synthRes.text.slice(0, 80)}`,
      });

      const validVerifyApproval = isVerifyPhase && candidateApproved === true;
      if (!draftObj || (draftObj.plan !== undefined && !isStringArrayStrict(draftObj.plan)) || (!hasSubstantiveProposal(candidate) && !validVerifyApproval)) {
        cycleInvalid = true;
        if (jointAgreeBreaker(`invalid-candidate:${proposalId}`)) break;
        revLog.push(`Candidate ${proposalId} empty/invalid JSON.`);
        continue;
      }

      const candJson = JSON.stringify({
        proposalId,
        stance: candidate.stance,
        plan: candidate.plan,
        risks: candidate.risks,
        gptSubtasks: candidate.gptSubtasks,
        ...(typeof candidateApproved === 'boolean' ? { approved: candidateApproved } : {}),
        ...(candidate.finalAnswer ? { finalAnswer: candidate.finalAnswer } : {}),
      });
      const reviewPrompt = `${compactTask}${execContext}

请审核同一候选方案（版本 ${proposalId}）：
${candJson}

若完全认可且无需修改（包括在验收阶段核实无事实错误或夸大），设 "agreed": true 且 "requiredChanges": []；否则设 false 并填写 "requiredChanges"。必须回传完全一致的 "proposalId"：
{"proposalId":"${proposalId}","agreed":true,"edits":[],"requiredChanges":[]}`;

      const [rA, rB] = await Promise.all([
        stage('Joint review').run(
          { provider: col.decisionA.provider, model: col.decisionA.model, effort: col.decisionA.effort, prompt: reviewPrompt },
          readOnlyConfig,
          ceilingConfig,
        ),
        stage('Joint review').run(
          { provider: col.decisionB.provider, model: col.decisionB.model, effort: col.decisionB.effort, prompt: reviewPrompt },
          readOnlyConfig,
          ceilingConfig,
        ),
      ]);
      const pA = parseCollaborateReview(rA.text, proposalId, candidate.plan);
      const pB = parseCollaborateReview(rB.text, proposalId, candidate.plan);
      steps.push(
        {
          stage: 'decision',
          provider: col.decisionA.provider,
          model: col.decisionA.model,
          effort: col.decisionA.effort,
          role: `Joint Review #A (${labelA})`,
          round: outer,
          durationMs: rA.durationMs,
          summary: `${proposalId} valid=${pA.valid} agreed=${pA.agreed}`,
        },
        {
          stage: 'decision',
          provider: col.decisionB.provider,
          model: col.decisionB.model,
          effort: col.decisionB.effort,
          role: `Joint Review #B (${labelB})`,
          round: outer,
          durationMs: rB.durationMs,
          summary: `${proposalId} valid=${pB.valid} agreed=${pB.agreed}`,
        },
      );

      consensusCard = candidate;
      approvedProposalId = proposalId;
      approvedCandidateFlag = candidateApproved;
      if (pA.valid && pB.valid && pA.agreed && pB.agreed) {
        consensusStatus = 'CONSENSUS';
        cycleAgreed = true;
        break;
      }
      cycleInvalid = !pA.valid || !pB.valid;
      const issueSig = [...pA.requiredChanges, ...pB.requiredChanges].sort().join('|') || 'disagree';
      revLog.push(
        `Review ${proposalId}: #A agreed=${pA.agreed} [${pA.requiredChanges.join('；')}]; #B agreed=${pB.agreed} [${pB.requiredChanges.join('；')}]`,
      );
      if (jointAgreeBreaker(`collab:${outer}:${issueSig}`)) {
        runWarnings.push('Repeated identical disagreement stopped joint Collaborate consensus loop.');
        break;
      }
    }

    if (!cycleAgreed) {
      consensusStatus = cycleInvalid ? 'INVALID' : 'DISAGREEMENT';
      return withQualityMeta({
        runId,
        timestamp: Date.now(),
        topology: 'Dual · Collaborate (2→1)',
        orchestratorEnabled: true,
        decisionMode: 'collaborate',
        executionStrategy: 'single',
        selectedDualMode,
        approved: false,
        consensusStatus,
        proposalId: approvedProposalId || undefined,
        roundsUsed: jointCycles,
        deliverables: [
          {
            id: 'collab_no_consensus',
            title: `协作未统一意见（${labelA} × ${labelB} · 已阻止执行）`,
            providerLabel: `${providerName(col.decisionA.provider)} × ${providerName(col.decisionB.provider)}`,
            model: `${col.decisionA.model} × ${col.decisionB.model}`,
            effort: `${col.decisionA.effort}/${col.decisionB.effort}`,
            content: [
              `> ⚠️ 状态：\`${consensusStatus}\`（版本 \`${approvedProposalId || '-'}\`）。\n>\n${revLog.map((d) => `> - ${d}`).join('\n')}`,
              lastDeliverable || consensusCard.finalAnswer || formatPlanText(consensusCard),
            ].join('\n\n---\n\n'),
          },
        ],
        steps,
        totalDurationMs: Date.now() - startedAt,
      });
    }

    // Check mid-run user interjection before accepting or dispatching to Executor C
    const midNotes = pullNotesFor(collabCursor);
    if (midNotes.length > 0) {
      collabUserNotes.push(...midNotes);
      continue;
    }

    // If C already returned DONE and A+B approved cleanly without needing further execution
    const postExecApproved =
      isVerifyPhase &&
      (approvedCandidateFlag === true ||
        (approvedCandidateFlag !== false && (consensusCard.plan.length === 0 || Boolean(consensusCard.finalAnswer))));
    if (postExecApproved) {
      const fa = consensusCard.finalAnswer?.trim() ?? '';
      const isAcceptToken = /^(accept|approved|pass|done|同意|通过)\b/i.test(fa) && fa.length <= 80;
      const resolved =
        fa && !isAcceptToken && (!lastDeliverable || fa.length >= Math.min(80, lastDeliverable.length * 0.4))
          ? fa
          : lastDeliverable.trim();
      if (!resolved) {
        runWarnings.push('Collaborate rejected empty deliverable at final verification.');
        lastExecReport = {
          status: 'HANDBACK',
          deliverable: '',
          completed: [],
          blocker: 'Empty deliverable rejected at final verification.',
          summary: 'empty deliverable',
          explicitTrailer: false,
        };
        if (jointAgreeBreaker('collab-empty-final')) break;
        continue;
      }
      lastDeliverable = resolved;
      agreedAndFinal = true;
      finalReviewRan = true;
      break;
    }

    const directives = [...consensusCard.plan, ...consensusCard.gptSubtasks].filter(Boolean);
    const cPrompt = `${compactTask}${notesBlock}

Approved Joint Decision (${labelA} × ${labelB}, ${approvedProposalId}):
${consensusCard.stance ? `Conclusion: ${consensusCard.stance}\n` : ''}${directives.length > 0 ? `Plan / Instructions:\n- ${directives.join('\n- ')}\n` : ''}${consensusCard.risks.length > 0 ? `Constraints & risks:\n- ${consensusCard.risks.join('\n- ')}\n` : ''}${lastDeliverable ? `\nPrevious deliverable:\n${buildReworkExcerpt(lastDeliverable, [], 3000)}\n` : ''}
Execution relay protocol:
- Execute cleanly and output your deliverable.
- If a blocking question or design decision arises requiring ${labelA} × ${labelB} to decide, append trailer status="HANDBACK".
- If complete, append trailer status="DONE":
<<<BIMO_HANDOFF>>>{"status":"DONE | HANDBACK | CHECKPOINT","completed":["item"],"blocker":"","decisionNeeded":"","summary":"brief summary"}<<<END_BIMO_HANDOFF>>>`;

    const cRes = await stage('Relay execute').run(
      { provider: col.executor.provider, model: col.executor.model, effort: col.executor.effort, prompt: cPrompt },
      ceilingConfig,
      ceilingConfig,
    );
    totalRelayTurns++;
    const cRep = parseRelayExecutorReport(cRes.text);
    lastExecReport = cRep;
    if (cRep.deliverable) lastDeliverable = cRep.deliverable;
    steps.push({
      stage: 'execution',
      provider: col.executor.provider,
      model: col.executor.model,
      effort: col.executor.effort,
      role: `Executor C (${labelC})`,
      round: outer,
      durationMs: cRes.durationMs,
      summary: `${cRep.status}: ${cRep.summary.slice(0, 90)}`,
    });

    if (cRep.status === 'DONE' && !cRep.deliverable.trim() && !lastDeliverable.trim()) {
      lastExecReport = {
        ...cRep,
        status: 'HANDBACK',
        blocker: 'Executor returned DONE with empty deliverable.',
      };
      if (jointAgreeBreaker('c-empty-done')) {
        runWarnings.push(`Executor C (${labelC}) repeatedly returned DONE with empty deliverable.`);
        break;
      }
      continue;
    }

    if (cRep.status === 'DONE' && qualityPolicy && !qualityPolicy.finalOutputReview) {
      const postCNotes = pullNotesFor(collabCursor);
      if (postCNotes.length > 0) {
        collabUserNotes.push(...postCNotes);
        continue;
      }
      agreedAndFinal = true;
      break;
    }

    if (cRep.status === 'HANDBACK') {
      const hKey = cRep.decisionNeeded || cRep.blocker || cRep.summary;
      if (jointAgreeBreaker(`c-handback:${hKey}`)) {
        runWarnings.push(`Circuit breaker stopped repeated executor handback (${labelC}).`);
        break;
      }
    }
  }

  const rawCollabContent = lastDeliverable.trim();
  let outItem: DeliverableItem = {
    id: agreedAndFinal ? 'collab_consensus_final' : 'collab_stalled',
    title: agreedAndFinal
      ? `协作完成（${labelA} × ${labelB} → ${labelC} · 已确认 ${approvedProposalId}）`
      : `协作未最终确认（${labelA} × ${labelB} → ${labelC}）`,
    providerLabel: `${providerName(col.decisionA.provider)} × ${providerName(col.decisionB.provider)} → ${providerName(col.executor.provider)}`,
    model: `${col.decisionA.model} × ${col.decisionB.model} → ${col.executor.model}`,
    effort: `${col.decisionA.effort}/${col.decisionB.effort}/${col.executor.effort}`,
    content: agreedAndFinal
      ? rawCollabContent
      : rawCollabContent || `> ⚠️ 协作未产生有效交付件，已中止完成判定。\n\n${formatPlanText(consensusCard)}`,
  };

  let unifiedEdited = false;
  let factCheckPassed: boolean | undefined =
    qualityPolicy?.factVerification !== true
      ? undefined
      : reviewTruncated
        ? undefined
        : agreedAndFinal && finalReviewRan
          ? true
          : !agreedAndFinal
            ? false
            : undefined;
  if (agreedAndFinal) {
    const unified = await maybeUnifyDeliverable(outItem, 'collaborate');
    outItem = unified.item;
    unifiedEdited = unified.unifiedEdited;
    if (unified.factCheckPassed !== undefined && !reviewTruncated) {
      factCheckPassed = unified.factCheckPassed;
    }
  }

  return withQualityMeta({
    runId,
    timestamp: Date.now(),
    topology: 'Dual · Collaborate (2→1)',
    orchestratorEnabled: true,
    decisionMode: 'collaborate',
    executionStrategy: 'single',
    selectedDualMode,
    approved: agreedAndFinal,
    factCheckPassed,
    unifiedEdited,
    consensusStatus,
    proposalId: approvedProposalId || undefined,
    roundsUsed: jointCycles,
    deliverables: [outItem],
    steps,
    totalDurationMs: Date.now() - startedAt,
  });
}
