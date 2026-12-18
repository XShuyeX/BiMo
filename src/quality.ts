import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DecisionMode,
  OrchestrationResult,
  OrchestratorConfig,
  ProviderId,
  getTopologyTag,
  isWritablePermission,
  normalizeConfig,
} from './types.js';

export type ConcisenessLevel = 'concise' | 'balanced' | 'detailed';
export type SeverityThreshold = 'blockers_only' | 'major_and_blockers' | 'strict';
export type AutoRouteMode = 'off' | 'smart';

export interface QualityPolicy {
  rolePromptsEnabled: boolean;
  gptRolePrompt: string;
  geminiRolePrompt: string;
  finalOutputReview: boolean;
  unifiedEditor: boolean;
  factVerification: boolean;
  conciseness: ConcisenessLevel;
  severityGate: SeverityThreshold;
  protectCreativity: boolean;
  autoRoute: AutoRouteMode;
  rubric: string;
}

export const DEFAULT_GPT_ROLE_PROMPT =
  'Focus on precision, factual accuracy, logic, edge cases, and concrete dependencies or constraints. Do NOT add boilerplate disclaimers, repetitive hedging, defensive filler unrelated to the user decision, or wordy restatements.';

export const DEFAULT_GEMINI_ROLE_PROMPT =
  'Focus on clarity, creative problem-solving, and natural concise organization. Do NOT exaggerate completion, certainty, or coverage; explicitly separate verified facts from assumptions or estimates and verify concrete constraints before concluding.';

export const BALANCED_PRESET_RUBRIC = [
  'Goal: accurate, complete, concise, creative, and easy to follow.',
  '1. Check factual errors, logic gaps, missing key details, and unverified claims.',
  '2. Never exaggerate outcomes, treat speculation as fact, present partial checks as full validation, or fabricate completed work.',
  '3. Verify the user request is completely satisfied.',
  '4. Respect sound creative or unconventional approaches; do not reject merely for non-standard style.',
  '5. Include caveats or risks only when realistic and relevant to the user decision.',
  '6. Cut duplicate explanations, boilerplate disclaimers, overly defensive hedging, and filler summaries.',
  '7. Answer directly using natural, clear, concise language.',
  '8. Request rework only for substantive blockers, never wording preferences.',
  '9. Pass immediately once accurate and complete; never omit essential facts, constraints, or real risks just to be brief.',
].join('\n');

export const DEFAULT_QUALITY_POLICY: QualityPolicy = {
  rolePromptsEnabled: true,
  gptRolePrompt: '',
  geminiRolePrompt: '',
  finalOutputReview: true,
  unifiedEditor: true,
  factVerification: true,
  conciseness: 'balanced',
  severityGate: 'blockers_only',
  protectCreativity: true,
  autoRoute: 'off',
  rubric: '',
};

const VALID_CONCISENESS = new Set<ConcisenessLevel>(['concise', 'balanced', 'detailed']);
const VALID_SEVERITY = new Set<SeverityThreshold>(['blockers_only', 'major_and_blockers', 'strict']);
const VALID_AUTO_ROUTE = new Set<AutoRouteMode>(['off', 'smart']);

export function normalizeQualityPolicy(raw: Partial<QualityPolicy> = {}): QualityPolicy {
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
  const str = (v: unknown, maxLen: number) => (typeof v === 'string' ? v.trim().slice(0, maxLen) : '');
  const conciseness =
    typeof raw.conciseness === 'string' && VALID_CONCISENESS.has(raw.conciseness as ConcisenessLevel)
      ? (raw.conciseness as ConcisenessLevel)
      : DEFAULT_QUALITY_POLICY.conciseness;
  const severityGate =
    typeof raw.severityGate === 'string' && VALID_SEVERITY.has(raw.severityGate as SeverityThreshold)
      ? (raw.severityGate as SeverityThreshold)
      : DEFAULT_QUALITY_POLICY.severityGate;
  const autoRoute =
    typeof raw.autoRoute === 'string' && VALID_AUTO_ROUTE.has(raw.autoRoute as AutoRouteMode)
      ? (raw.autoRoute as AutoRouteMode)
      : DEFAULT_QUALITY_POLICY.autoRoute;

  return {
    rolePromptsEnabled: bool(raw.rolePromptsEnabled, DEFAULT_QUALITY_POLICY.rolePromptsEnabled),
    gptRolePrompt: str(raw.gptRolePrompt, 600),
    geminiRolePrompt: str(raw.geminiRolePrompt, 600),
    finalOutputReview: bool(raw.finalOutputReview, DEFAULT_QUALITY_POLICY.finalOutputReview),
    unifiedEditor: bool(raw.unifiedEditor, DEFAULT_QUALITY_POLICY.unifiedEditor),
    factVerification: bool(raw.factVerification, DEFAULT_QUALITY_POLICY.factVerification),
    conciseness,
    severityGate,
    protectCreativity: bool(raw.protectCreativity, DEFAULT_QUALITY_POLICY.protectCreativity),
    autoRoute,
    rubric: str(raw.rubric, 1200),
  };
}

export function needsFinalOutputReview(c: OrchestratorConfig, pol: QualityPolicy): boolean {
  if (!pol.finalOutputReview || !c.orchestratorEnabled) return false;
  if (c.orchestratorTopology === 'single') return true;
  if (c.dualSelectionMode === 'compare') return false;
  return true;
}

export function needsUnifiedEditor(c: OrchestratorConfig, pol: QualityPolicy, effectiveMode?: DecisionMode): boolean {
  if (!pol.unifiedEditor || !c.orchestratorEnabled) return false;
  if (c.orchestratorTopology === 'single') return false;
  const mode = effectiveMode ?? (c.dualSelectionMode === 'auto' ? undefined : c.dualSelectionMode);
  if (!mode || mode === 'compare') return false;
  if (mode === 'collaborate') {
    const col = c.dualOrchestrator.collaborate;
    const hasGemini = col.decisionA.provider === 'gemini' || col.decisionB.provider === 'gemini' || col.executor.provider === 'gemini';
    return hasGemini && col.executor.provider === 'gpt';
  }
  if (mode === 'supervise') {
    const sup = c.dualOrchestrator.supervise;
    return sup.executor.provider === 'gpt' && (sup.planner.provider === 'gemini' || sup.supervisor.provider === 'gemini');
  }
  return false;
}

export function isStringArrayStrict(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((item) => typeof item === 'string');
}

export function extractJsonObject<T = Record<string, unknown>>(raw: string): T | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced ? fenced[1].trim() : '', trimmed];

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as T;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

const CREATOR_STAGE_RE = /^(Direct|Draft|Propose|Synthesize|Execute|Split|Compare output|Unify output|Relay plan|Relay execute|Joint plan|Worker plan|Worker execute|Branch A plan|Branch A execute|Branch B plan|Branch B execute)$/i;
const REVIEW_STAGE_RE = /^(Review|Verify|Review proposal|Review plan|Verify output|Verify consistency|Relay review|Joint review|Supervise gate)$/i;

function concisenessInstruction(level: ConcisenessLevel): string {
  if (level === 'concise') {
    return 'Style & length: Be concise and direct. Lead with the answer, omit filler/boilerplate/repetitive restatements, and keep essential facts and key constraints.';
  }
  if (level === 'detailed') {
    return 'Style & length: Be thorough where depth adds decision value—explain tradeoffs, dependencies, and edge cases clearly without boilerplate disclaimers.';
  }
  return 'Style & length: Keep the response balanced, natural, and crisp—direct explanation with essential caveats only, no defensive filler.';
}

/**
 * Builds stage-aware guidance injected into model calls by Session.run().
 * Ensures creator, execution, unify, and review stages all receive their complementary directives.
 */
export function buildStageDirectives(
  provider: ProviderId,
  stage: string | undefined,
  pol: QualityPolicy,
): string {
  const stageName = stage ?? 'Direct';
  const lines: string[] = [];

  if (pol.rolePromptsEnabled) {
    const custom = provider === 'gpt' ? pol.gptRolePrompt : pol.geminiRolePrompt;
    const roleText = custom.trim() || (provider === 'gpt' ? DEFAULT_GPT_ROLE_PROMPT : DEFAULT_GEMINI_ROLE_PROMPT);
    lines.push(`Role guidance (${provider === 'gpt' ? 'GPT' : 'Gemini'}): ${roleText}`);
  }

  if (CREATOR_STAGE_RE.test(stageName) || !REVIEW_STAGE_RE.test(stageName)) {
    lines.push(concisenessInstruction(pol.conciseness));
    if (pol.factVerification) {
      lines.push(
        'Evidence discipline: Clearly separate verified facts from estimates or assumptions; never claim partial checks prove full verification.',
      );
    }
    if (pol.rubric.trim()) {
      lines.push(`Quality & acceptance criteria:\n${pol.rubric.trim()}`);
    }
  } else {
    if (pol.protectCreativity) {
      lines.push(
        'Creativity protection: Do not reject a sound, novel, or unconventional solution merely because it is non-standard. Place optional/style/conservative suggestions in "minors", not "blockers".',
      );
    }
    if (pol.factVerification) {
      lines.push(
        'Fact & exaggeration check: Flag any overstated completion, speculative claim presented as fact, or fabricated verification in "unverifiedClaims".',
      );
    }
    if (pol.rubric.trim()) {
      lines.push(`Additional review criteria:\n${pol.rubric.trim()}`);
    }
  }

  if (lines.length === 0) return '';
  lines.push('If the prompt above requires a strict JSON schema, return ONLY valid JSON matching that exact schema.');
  return `\n\n[BiMo Quality Directives]\n${lines.join('\n')}`;
}

export interface StructuredReviewVerdict {
  verdict: 'PASS' | 'REVISE' | 'INVALID';
  issues: string[];
  fixes: string[];
  blockers: string[];
  majors: string[];
  minors: string[];
  unverifiedClaims: string[];
  advisories: string[];
  finalSummary?: string;
  promotedFromMinorOnly?: boolean;
}

function cleanStrings(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list.map((s) => (typeof s === 'string' ? s.trim() : '')).filter((s) => s.length > 0);
}

/**
 * Parses review JSON supporting both v1.4.1 (`verdict`, `issues`, `fixes`) and
 * v1.5.0 severity-graded (`blockers`, `majors`, `minors`, `unverifiedClaims`) formats.
 */
export function parseStructuredReviewVerdict(
  raw: string,
  opts: { severityGate?: SeverityThreshold; factVerification?: boolean } = {},
): StructuredReviewVerdict {
  const severityGate = opts.severityGate ?? 'blockers_only';
  const factVerification = opts.factVerification !== false;

  const invalid = (msg: string, fix = 'Return strict JSON matching the requested schema'): StructuredReviewVerdict => ({
    verdict: 'INVALID',
    issues: [msg],
    fixes: [fix],
    blockers: [msg],
    majors: [],
    minors: [],
    unverifiedClaims: [],
    advisories: [],
    finalSummary: undefined,
  });

  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (!obj) {
    return invalid(
      'Reviewer response missing valid JSON object',
      'Output strict JSON with "verdict": "PASS" | "REVISE" and "issues": string[]',
    );
  }

  const verdictRaw = typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : '';
  const hasSeverityFields =
    obj.blockers !== undefined ||
    obj.majors !== undefined ||
    obj.minors !== undefined ||
    obj.unverifiedClaims !== undefined;

  if (!hasSeverityFields && !isStringArrayStrict(obj.issues)) {
    return invalid(
      'Reviewer JSON missing required string array field "issues"',
      'Include "issues": [] (array of strings)',
    );
  }

  for (const field of ['issues', 'fixes', 'blockers', 'majors', 'minors', 'unverifiedClaims'] as const) {
    if (obj[field] !== undefined && !isStringArrayStrict(obj[field])) {
      return invalid(`Reviewer JSON "${field}" field must be an array of strings`, `Return "${field}" as string[]`);
    }
  }

  const finalSummary = typeof obj.finalSummary === 'string' ? obj.finalSummary.trim() : undefined;
  const legacyIssues = cleanStrings(obj.issues);
  const fixes = cleanStrings(obj.fixes);

  if (verdictRaw !== 'PASS' && verdictRaw !== 'REVISE') {
    return {
      ...invalid(`Unrecognized reviewer verdict: ${verdictRaw || '(empty)'}`),
      fixes: fixes.length > 0 ? fixes : ['Return strict JSON with "verdict": "PASS" or "REVISE"'],
      finalSummary,
    };
  }

  // Legacy schema path (preserves exact v1.4.1 fail-closed contract)
  if (!hasSeverityFields) {
    if (verdictRaw === 'PASS') {
      if (legacyIssues.length > 0 || fixes.length > 0) {
        const merged = legacyIssues.length > 0 ? legacyIssues : fixes;
        return {
          verdict: 'REVISE',
          issues: merged,
          fixes: fixes.length > 0 ? fixes : merged,
          blockers: merged,
          majors: [],
          minors: [],
          unverifiedClaims: [],
          advisories: [],
          finalSummary,
        };
      }
      return {
        verdict: 'PASS',
        issues: [],
        fixes: [],
        blockers: [],
        majors: [],
        minors: [],
        unverifiedClaims: [],
        advisories: [],
        finalSummary,
      };
    }

    const revIssues = legacyIssues.length > 0 ? legacyIssues : ['Reviewer requested revision'];
    return {
      verdict: 'REVISE',
      issues: revIssues,
      fixes,
      blockers: revIssues,
      majors: [],
      minors: [],
      unverifiedClaims: [],
      advisories: [],
      finalSummary,
    };
  }

  // Structured severity-gated path
  const blockers = cleanStrings(obj.blockers);
  const majors = cleanStrings(obj.majors);
  const minors = cleanStrings(obj.minors);
  const unverifiedClaims = cleanStrings(obj.unverifiedClaims);

  const effectiveUnverified = factVerification ? unverifiedClaims : [];
  let blocking: string[] = [];
  let advisories: string[] = [];

  if (severityGate === 'strict') {
    blocking = Array.from(new Set([...blockers, ...majors, ...minors, ...effectiveUnverified, ...legacyIssues]));
    advisories = [];
  } else if (severityGate === 'major_and_blockers') {
    blocking = Array.from(new Set([...blockers, ...majors, ...effectiveUnverified]));
    advisories = minors;
  } else {
    // blockers_only
    blocking = Array.from(new Set([...blockers, ...effectiveUnverified]));
    advisories = Array.from(new Set([...majors, ...minors]));
  }

  const classifiedSet = new Set([...blockers, ...majors, ...minors, ...unverifiedClaims].map((s) => s.toLowerCase()));
  const unclassifiedIssues = legacyIssues.filter((s) => !classifiedSet.has(s.toLowerCase()));

  if (verdictRaw === 'PASS') {
    if (blocking.length > 0 || unclassifiedIssues.length > 0 || (severityGate === 'strict' && fixes.length > 0)) {
      const combined = Array.from(new Set([...blocking, ...unclassifiedIssues]));
      const merged = combined.length > 0 ? combined : fixes;
      return {
        verdict: 'REVISE',
        issues: merged,
        fixes: fixes.length > 0 ? fixes : merged,
        blockers,
        majors,
        minors,
        unverifiedClaims,
        advisories,
        finalSummary,
      };
    }
    return {
      verdict: 'PASS',
      issues: [],
      fixes: [],
      blockers,
      majors,
      minors,
      unverifiedClaims,
      advisories: Array.from(new Set([...advisories, ...(advisories.length === 0 ? legacyIssues : [])])),
      finalSummary,
    };
  }

  // verdictRaw === 'REVISE'

  if (blocking.length === 0 && severityGate !== 'strict' && unclassifiedIssues.length === 0) {
    const promotedAdvisories = Array.from(new Set(advisories));
    if (promotedAdvisories.length > 0) {
      return {
        verdict: 'PASS',
        issues: [],
        fixes: [],
        blockers,
        majors,
        minors,
        unverifiedClaims,
        advisories: promotedAdvisories,
        finalSummary,
        promotedFromMinorOnly: true,
      };
    }
  }

  const finalBlocking = Array.from(
    new Set(
      unclassifiedIssues.length > 0 || blocking.length > 0
        ? [...blocking, ...unclassifiedIssues]
        : legacyIssues.length > 0
          ? legacyIssues
          : ['Reviewer requested revision'],
    ),
  );

  return {
    verdict: 'REVISE',
    issues: finalBlocking,
    fixes: fixes.length > 0 ? fixes : finalBlocking,
    blockers,
    majors,
    minors,
    unverifiedClaims,
    advisories,
    finalSummary,
  };
}

export interface ConsistencyCheckResult {
  valid: boolean;
  consistent: boolean;
  droppedFacts: string[];
  addedExaggerations: string[];
  contradictions: string[];
  fixes: string[];
}

export function parseConsistencyCheck(raw: string): ConsistencyCheckResult {
  const invalid = (reason: string): ConsistencyCheckResult => ({
    valid: false,
    consistent: false,
    droppedFacts: [],
    addedExaggerations: [],
    contradictions: [reason],
    fixes: ['Preserve every verified fact, constraint, and caveat verbatim without exaggerating.'],
  });

  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (!obj || typeof obj.consistent !== 'boolean') {
    return invalid('Consistency check JSON missing boolean "consistent"');
  }
  for (const field of ['droppedFacts', 'addedExaggerations', 'contradictions', 'fixes'] as const) {
    if (obj[field] !== undefined && !isStringArrayStrict(obj[field])) {
      return invalid(`Consistency check "${field}" must be string[]`);
    }
  }

  const droppedFacts = cleanStrings(obj.droppedFacts);
  const addedExaggerations = cleanStrings(obj.addedExaggerations);
  const contradictions = cleanStrings(obj.contradictions);
  const fixes = cleanStrings(obj.fixes);
  const anyFailure = droppedFacts.length > 0 || addedExaggerations.length > 0 || contradictions.length > 0;

  return {
    valid: true,
    consistent: obj.consistent && !anyFailure,
    droppedFacts,
    addedExaggerations,
    contradictions,
    fixes,
  };
}

export interface DualModeSelection {
  mode: DecisionMode;
  source: 'prompt_auto' | 'manual';
  reason: string;
}

const EXPLICIT_COMPARE_RE = /(?:使用|用|走|开启)?\s*(?:对比模式|compare\s*mode)/i;
const EXPLICIT_SUPERVISE_RE = /(?:使用|用|走|开启)?\s*(?:监督模式|审查模式|supervise\s*mode)/i;
const EXPLICIT_COLLAB_RE = /(?:使用|用|走|开启)?\s*(?:协作模式|collaborate\s*mode)/i;

const AUTO_COMPARE_RE =
  /(对比|比较|两个方案|多方案|备选|PK|arena|各自给出|分别给出|独立给出|发散|头脑风暴|compare|versus|\bvs\.?\b|alternatives|side[- ]by[- ]side|two approaches|brainstorm)/i;
const AUTO_SUPERVISE_RE =
  /(审查|审核|复查|验收|检查|质检|把关|漏洞|安全|修复|重构|调试|排错|测试|严谨|核验|supervise|review|audit|verify|security|fix|debug|refactor|production|critique)/i;

/**
 * Selects Collaborate, Compare, or Supervise automatically from prompt intent when dualSelectionMode === 'auto'.
 */
export function selectDualModeFromPrompt(
  task: string,
  contextBrief: string | undefined,
  config: OrchestratorConfig,
): DualModeSelection {
  if (config.dualSelectionMode !== 'auto') {
    return {
      mode: config.dualSelectionMode,
      source: 'manual',
      reason: `Pinned to ${config.dualSelectionMode} in panel.`,
    };
  }
  const combined = `${task}\n${contextBrief ?? ''}`.trim();
  if (EXPLICIT_COMPARE_RE.test(combined)) {
    return { mode: 'compare', source: 'prompt_auto', reason: 'Prompt explicitly requested Compare mode.' };
  }
  if (EXPLICIT_SUPERVISE_RE.test(combined)) {
    return { mode: 'supervise', source: 'prompt_auto', reason: 'Prompt explicitly requested Supervise mode.' };
  }
  if (EXPLICIT_COLLAB_RE.test(combined)) {
    return { mode: 'collaborate', source: 'prompt_auto', reason: 'Prompt explicitly requested Collaborate mode.' };
  }
  if (AUTO_COMPARE_RE.test(combined)) {
    return {
      mode: 'compare',
      source: 'prompt_auto',
      reason: 'Prompt seeks independent comparison, alternatives, or brainstorming.',
    };
  }
  if (AUTO_SUPERVISE_RE.test(combined) || isWritablePermission(config.permissions)) {
    return {
      mode: 'supervise',
      source: 'prompt_auto',
      reason: isWritablePermission(config.permissions)
        ? 'Writable workspace task routed to Supervise quality gate.'
        : 'Prompt emphasizes auditing, debugging, verification, or strict correctness.',
    };
  }
  return {
    mode: 'collaborate',
    source: 'prompt_auto',
    reason: 'General design/synthesis task routed to dual Collaborate planning.',
  };
}

export interface RelayPlannerAction {
  valid: boolean;
  action: 'EXECUTE' | 'DONE' | 'NEED_USER' | 'INVALID';
  plan: string[];
  acceptanceCriteria: string[];
  instructionForExecutor: string;
  finalAnswer?: string;
  questionForUser?: string;
  error?: string;
}

export function parseRelayPlannerAction(raw: string): RelayPlannerAction {
  const obj = extractJsonObject<Record<string, unknown>>(raw);
  if (!obj) {
    return {
      valid: false,
      action: 'INVALID',
      plan: [],
      acceptanceCriteria: [],
      instructionForExecutor: '',
      error: 'Planner response missing valid JSON object.',
    };
  }
  const act = typeof obj.action === 'string' ? obj.action.trim().toUpperCase() : '';
  const plan = cleanStrings(obj.plan);
  const acceptanceCriteria = cleanStrings(obj.acceptanceCriteria);
  const instructionForExecutor =
    typeof obj.instructionForExecutor === 'string' ? obj.instructionForExecutor.trim() : '';
  const finalAnswer = typeof obj.finalAnswer === 'string' ? obj.finalAnswer.trim() : undefined;
  const questionForUser =
    typeof obj.questionForUser === 'string' ? obj.questionForUser.trim() : undefined;

  if (act === 'EXECUTE') {
    if (!instructionForExecutor && plan.length === 0) {
      return {
        valid: false,
        action: 'INVALID',
        plan,
        acceptanceCriteria,
        instructionForExecutor,
        error: 'Planner action EXECUTE requires non-empty plan or instructionForExecutor.',
      };
    }
    return {
      valid: true,
      action: 'EXECUTE',
      plan,
      acceptanceCriteria,
      instructionForExecutor: instructionForExecutor || plan.join('\n'),
      finalAnswer,
      questionForUser,
    };
  }
  if (act === 'DONE') {
    return {
      valid: true,
      action: 'DONE',
      plan,
      acceptanceCriteria,
      instructionForExecutor,
      finalAnswer,
      questionForUser,
    };
  }
  if (act === 'NEED_USER') {
    return {
      valid: true,
      action: 'NEED_USER',
      plan,
      acceptanceCriteria,
      instructionForExecutor,
      finalAnswer,
      questionForUser: questionForUser || 'Planner requested clarification before continuing.',
    };
  }
  return {
    valid: false,
    action: 'INVALID',
    plan,
    acceptanceCriteria,
    instructionForExecutor,
    error: `Unrecognized planner action: ${act || '(empty)'}`,
  };
}

export interface RelayExecutorReport {
  status: 'DONE' | 'HANDBACK' | 'CHECKPOINT';
  deliverable: string;
  completed: string[];
  blocker?: string;
  decisionNeeded?: string;
  summary: string;
  explicitTrailer: boolean;
}

export function parseRelayExecutorReport(raw: string): RelayExecutorReport {
  const trimmed = raw.trim();
  const markerMatch = trimmed.match(/<<<BIMO_HANDOFF>>>\s*([\s\S]*?)\s*<<<END_BIMO_HANDOFF>>>/i);

  const normalizeTrailer = (
    obj: Record<string, unknown>,
    bodyText: string,
    explicitTrailer: boolean,
  ): RelayExecutorReport | null => {
    const rawStatus = typeof obj.status === 'string' ? obj.status.trim().toUpperCase() : '';
    if (rawStatus !== 'DONE' && rawStatus !== 'HANDBACK' && rawStatus !== 'CHECKPOINT') {
      return null;
    }
    const completed = cleanStrings(obj.completed);
    const blocker = typeof obj.blocker === 'string' && obj.blocker.trim() ? obj.blocker.trim() : undefined;
    const decisionNeeded =
      typeof obj.decisionNeeded === 'string' && obj.decisionNeeded.trim()
        ? obj.decisionNeeded.trim()
        : undefined;
    const objDeliverable = typeof obj.deliverable === 'string' ? obj.deliverable.trim() : '';
    const deliverable = bodyText || objDeliverable;
    const summary =
      (typeof obj.summary === 'string' && obj.summary.trim()) ||
      blocker ||
      decisionNeeded ||
      deliverable.slice(0, 200);
    return {
      status: rawStatus as 'DONE' | 'HANDBACK' | 'CHECKPOINT',
      deliverable,
      completed,
      blocker,
      decisionNeeded,
      summary,
      explicitTrailer,
    };
  };

  if (markerMatch) {
    const obj = extractJsonObject<Record<string, unknown>>(markerMatch[1]);
    const body = trimmed.replace(markerMatch[0], '').trim();
    if (obj) {
      const rep = normalizeTrailer(obj, body, true);
      if (rep) return rep;
    }
  }

  // Whole output is JSON
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const obj = extractJsonObject<Record<string, unknown>>(trimmed);
    if (obj) {
      const rep = normalizeTrailer(obj, '', true);
      if (rep) return rep;
    }
  }

  // Trailing fenced JSON with status
  const trailingFence = trimmed.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```\s*$/i);
  if (trailingFence) {
    const obj = extractJsonObject<Record<string, unknown>>(trailingFence[1]);
    if (obj) {
      const body = trimmed.slice(0, trailingFence.index).trim();
      const rep = normalizeTrailer(obj, body, true);
      if (rep) return rep;
    }
  }

  return {
    status: 'DONE',
    deliverable: trimmed,
    completed: [],
    summary: trimmed.slice(0, 200),
    explicitTrailer: false,
  };
}

export interface AutoRouteDecision {
  tier: 'simple' | 'moderate' | 'complex';
  appliedMode: string;
  reason: string;
  savedCalls: number;
}

const COMPLEX_INTENT_RE =
  /(对比|比较|审查|评审|架构|重构|设计方案|安全|漏洞|代码实现|排错|compare|review|audit|architect|refactor|security|trade-?off|step-by-step|debug|implement)/i;

function estimateBaseCalls(c: OrchestratorConfig): number {
  if (!c.orchestratorEnabled) return 1;
  if (c.orchestratorTopology === 'single') return 2;
  if (c.dualSelectionMode === 'compare') return 4;
  if (c.dualSelectionMode === 'supervise') return 3;
  return 6;
}

/**
 * Classifies prompt complexity deterministically (0 extra LLM calls) when `autoRoute === 'smart'`.
 * Never weakens security or writable workspace checks.
 */
export function classifyTaskComplexity(
  task: string,
  contextBrief: string | undefined,
  config: OrchestratorConfig,
): { tier: 'simple' | 'moderate' | 'complex'; appliedConfig: OrchestratorConfig; decision: AutoRouteDecision } {
  const trimmed = task.trim();
  const baseCalls = estimateBaseCalls(config);

  if (!config.orchestratorEnabled) {
    return {
      tier: 'complex',
      appliedConfig: config,
      decision: {
        tier: 'complex',
        appliedMode: getTopologyTag(config),
        reason: 'Already in Normal single-model mode.',
        savedCalls: 0,
      },
    };
  }

  if (
    isWritablePermission(config.permissions) ||
    COMPLEX_INTENT_RE.test(trimmed) ||
    trimmed.includes('```') ||
    trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0).length >= 3
  ) {
    return {
      tier: 'complex',
      appliedConfig: config,
      decision: {
        tier: 'complex',
        appliedMode: getTopologyTag(config),
        reason: isWritablePermission(config.permissions)
          ? 'Writable workspace permissions require full configured checks.'
          : 'Task involves analysis, architecture, comparison, review, or multi-part detail.',
        savedCalls: 0,
      },
    };
  }

  if (trimmed.length <= 140 && !contextBrief?.trim() && !trimmed.includes('\n')) {
    const useGemini =
      config.orchestratorTopology === 'dual' ||
      config.singleOrchestrator.planner.provider === 'gemini' ||
      config.normal.provider === 'gemini';
    const simpleModel = useGemini ? 'Gemini 4 Neon' : config.singleOrchestrator.planner.model;
    const simpleEffort = useGemini ? 'high' : config.singleOrchestrator.planner.effort;
    const appliedConfig = normalizeConfig({
      ...config,
      orchestratorEnabled: false,
      normal: {
        provider: useGemini ? 'gemini' : 'gpt',
        model: simpleModel,
        effort: simpleEffort,
      },
    });
    return {
      tier: 'simple',
      appliedConfig,
      decision: {
        tier: 'simple',
        appliedMode: `Direct (${simpleModel})`,
        reason: 'Short read-only Q&A routed directly to 1 model call.',
        savedCalls: Math.max(0, baseCalls - 1),
      },
    };
  }

  return {
    tier: 'complex',
    appliedConfig: config,
    decision: {
      tier: 'complex',
      appliedMode: getTopologyTag(config),
      reason: 'Using configured native relay orchestration.',
      savedCalls: 0,
    },
  };
}

export interface QualityMetricsData {
  runs: number;
  firstPassApprovals: number;
  reworkCount: number;
  blockerCount: number;
  majorCount: number;
  minorCount: number;
  exaggerationsCaught: number;
  consistencyChecks: number;
  consistencyPasses: number;
  consistencyRepairs: number;
  consistencyFallbacks: number;
  autoRouteSimpleRuns: number;
  autoRouteSavedCalls: number;
  providerCalls: { gpt: number; gemini: number };
  providerDurationMs: { gpt: number; gemini: number };
  modeRuns: Record<string, number>;
}

export interface QualityMetricsSummary extends QualityMetricsData {
  firstPassRate: number | null;
  avgMs: { gpt: number | null; gemini: number | null };
  recommendation: string;
}

const EMPTY_METRICS = (): QualityMetricsData => ({
  runs: 0,
  firstPassApprovals: 0,
  reworkCount: 0,
  blockerCount: 0,
  majorCount: 0,
  minorCount: 0,
  exaggerationsCaught: 0,
  consistencyChecks: 0,
  consistencyPasses: 0,
  consistencyRepairs: 0,
  consistencyFallbacks: 0,
  autoRouteSimpleRuns: 0,
  autoRouteSavedCalls: 0,
  providerCalls: { gpt: 0, gemini: 0 },
  providerDurationMs: { gpt: 0, gemini: 0 },
  modeRuns: {},
});

/**
 * Stores non-sensitive aggregate counters per workspace hash (zero prompts, outputs, or file paths).
 */
export class QualityMetricsStore {
  public readonly file: string;

  constructor(dataDir: string, scopeHash: string) {
    const safeHash = /^[a-f0-9]{12}$/i.test(scopeHash)
      ? scopeHash
      : crypto.createHash('sha256').update(scopeHash).digest('hex').slice(0, 12);
    this.file = path.join(dataDir, `quality-metrics-${safeHash}.json`);
  }

  public load(): QualityMetricsData {
    try {
      if (!fs.existsSync(this.file)) return EMPTY_METRICS();
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<QualityMetricsData>;
      const empty = EMPTY_METRICS();
      const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
      const modes: Record<string, number> = {};
      if (raw.modeRuns && typeof raw.modeRuns === 'object' && !Array.isArray(raw.modeRuns)) {
        for (const [k, v] of Object.entries(raw.modeRuns)) {
          if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
            modes[String(k).slice(0, 32)] = Math.floor(v);
          }
        }
      }
      return {
        runs: num(raw.runs),
        firstPassApprovals: num(raw.firstPassApprovals),
        reworkCount: num(raw.reworkCount),
        blockerCount: num(raw.blockerCount),
        majorCount: num(raw.majorCount),
        minorCount: num(raw.minorCount),
        exaggerationsCaught: num(raw.exaggerationsCaught),
        consistencyChecks: num(raw.consistencyChecks),
        consistencyPasses: num(raw.consistencyPasses),
        consistencyRepairs: num(raw.consistencyRepairs),
        consistencyFallbacks: num(raw.consistencyFallbacks),
        autoRouteSimpleRuns: num(raw.autoRouteSimpleRuns),
        autoRouteSavedCalls: num(raw.autoRouteSavedCalls),
        providerCalls: {
          gpt: num(raw.providerCalls?.gpt),
          gemini: num(raw.providerCalls?.gemini),
        },
        providerDurationMs: {
          gpt: num(raw.providerDurationMs?.gpt),
          gemini: num(raw.providerDurationMs?.gemini),
        },
        modeRuns: modes,
      };
    } catch {
      return EMPTY_METRICS();
    }
  }

  private save(data: QualityMetricsData): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, encoding: 'utf8' });
    fs.renameSync(tmp, this.file);
  }

  public recordRun(
    result: OrchestrationResult,
    events: ReadonlyArray<{ provider: string; elapsed?: number }>,
  ): QualityMetricsData {
    const data = this.load();
    data.runs += 1;
    const modeKey = String(result.decisionMode || 'unknown');
    data.modeRuns[modeKey] = (data.modeRuns[modeKey] ?? 0) + 1;

    if (result.approved === true && (result.roundsUsed ?? 1) <= 1) {
      data.firstPassApprovals += 1;
    }
    if ((result.roundsUsed ?? 0) > 1) {
      data.reworkCount += 1;
    }

    if (result.qualityStats) {
      data.blockerCount += result.qualityStats.blockers;
      data.majorCount += result.qualityStats.majors;
      data.minorCount += result.qualityStats.minors;
      data.exaggerationsCaught += result.qualityStats.exaggerationsCaught;
      if (result.qualityStats.consistencyPassed !== null) {
        data.consistencyChecks += 1;
        if (result.qualityStats.consistencyPassed) data.consistencyPasses += 1;
        else data.consistencyFallbacks += 1;
      }
      if (result.qualityStats.consistencyRepaired) {
        data.consistencyRepairs += 1;
      }
    }

    if (result.autoRouteDecision) {
      if (result.autoRouteDecision.tier === 'simple') data.autoRouteSimpleRuns += 1;
      data.autoRouteSavedCalls += result.autoRouteDecision.savedCalls;
    }

    for (const ev of events) {
      if (ev.provider === 'gpt' || ev.provider === 'gemini') {
        data.providerCalls[ev.provider] += 1;
        data.providerDurationMs[ev.provider] += Math.max(0, Math.floor(ev.elapsed ?? 0));
      }
    }

    try {
      this.save(data);
    } catch {
      // non-fatal stats write
    }
    return data;
  }

  public reset(): QualityMetricsData {
    const empty = EMPTY_METRICS();
    try {
      if (fs.existsSync(this.file)) fs.unlinkSync(this.file);
    } catch {
      // ignore
    }
    return empty;
  }

  public summarize(): QualityMetricsSummary {
    const d = this.load();
    const firstPassRate = d.runs > 0 ? Math.round((d.firstPassApprovals / d.runs) * 100) : null;
    const avgMs = {
      gpt: d.providerCalls.gpt > 0 ? Math.round(d.providerDurationMs.gpt / d.providerCalls.gpt) : null,
      gemini: d.providerCalls.gemini > 0 ? Math.round(d.providerDurationMs.gemini / d.providerCalls.gemini) : null,
    };

    let recommendation = 'Run tasks to collect workspace quality signals.';
    if (d.runs >= 3) {
      if (d.exaggerationsCaught > 0) {
        recommendation = `Caught ${d.exaggerationsCaught} unverified/exaggerated claim(s); keep Fact verification enabled.`;
      } else if (d.reworkCount > d.firstPassApprovals && d.minorCount > d.blockerCount) {
        recommendation = 'High rework driven by minor notes; keep Review gate on Blockers only.';
      } else if (d.autoRouteSavedCalls > 0) {
        recommendation = `Auto-route saved ${d.autoRouteSavedCalls} call(s) on simpler prompts.`;
      } else {
        recommendation = 'Balanced complementarity active; review metrics stay healthy.';
      }
    }

    return {
      ...d,
      firstPassRate,
      avgMs,
      recommendation,
    };
  }
}
