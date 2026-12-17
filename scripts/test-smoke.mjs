import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const PLUGIN_DIR = path.join(ROOT, 'plugins', 'bimo');
const SERVER_CJS = path.join(PLUGIN_DIR, 'dist', 'server.cjs');
const APP_HTML = path.join(PLUGIN_DIR, 'dist', 'app.html');

const tmpTestBundle = path.join(os.tmpdir(), `bimo-test-lib-${process.pid}.cjs`);
esbuild.buildSync({
  stdin: {
    contents: `
      export * from ${JSON.stringify(path.join(ROOT, 'src', 'types.ts'))};
      export * from ${JSON.stringify(path.join(ROOT, 'src', 'config-store.ts'))};
      export * from ${JSON.stringify(path.join(ROOT, 'src', 'orchestrator.ts'))};
      export * from ${JSON.stringify(path.join(ROOT, 'src', 'quota.ts'))};
      export * from ${JSON.stringify(path.join(ROOT, 'src', 'runners.ts'))};
      export * from ${JSON.stringify(path.join(ROOT, 'src', 'server.ts'))};
    `,
    resolveDir: ROOT,
    loader: 'ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: tmpTestBundle,
});

const lib = await import(`file://${tmpTestBundle.replace(/\\/g, '/')}`);
const {
  DEFAULT_CONFIG,
  MAX_CONTEXT_BRIEF_CHARS,
  normalizeConfig,
  getTopologyTag,
  runOrchestration,
  parseCodexRateLimitsPayload,
  parseAgyQuotaOutput,
  resolveAgyModelSlug,
  buildCodexExecArgs,
  buildAgyExecArgs,
  parseReviewVerdict,
  parseCollaborateRound2,
  enforcePermissionCeiling,
  resolveEffectivePermissions,
  sanitizePathText,
  parseAgyJsonResult,
  CliModelRunner,
  ConfigStore,
  resolveWorkspaceHash,
  mergeConfig,
} = lib.default ?? lib;

function createMockRunner(handler) {
  const calls = [];
  return {
    calls,
    async run(req, config) {
      calls.push({ ...req });
      const text = await handler(req, calls.length, config);
      return { text, durationMs: 5, resolvedModel: req.model };
    },
  };
}

async function testCatalogAndPermissions() {
  // 1. Decision vs Execution eligibility & all effort tiers
  const eligibilityCfg = normalizeConfig({
    orchestratorEnabled: true,
    normal: { provider: 'gpt', model: 'gpt-6.1-terra', effort: 'ultra' },
    decisionModels: {
      gpt: { enabled: true, model: 'gpt-6-luna', effort: 'max' }, // NOT allowed in decision -> falls back to gpt-6.3-astra
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'xhigh' }, // NOT allowed in decision -> falls back to Gemini 4 Neon
    },
    executionModels: {
      gpt: { enabled: true, model: 'gpt-6-luna', effort: 'max' }, // Allowed in execution
      gemini: { enabled: true, model: 'Gemini 4 Carbon', effort: 'high' }, // Allowed in execution
    },
  });

  assert.equal(eligibilityCfg.active, true);
  assert.equal(normalizeConfig({ active: false }).active, false);
  assert.equal(getTopologyTag(normalizeConfig({ active: false })), 'Off');
  assert.equal(eligibilityCfg.normal.model, 'gpt-6.1-terra');
  assert.equal(eligibilityCfg.normal.effort, 'ultra');
  assert.equal(eligibilityCfg.decisionModels.gpt.model, 'gpt-6.3-astra');
  assert.equal(eligibilityCfg.decisionModels.gemini.model, 'Gemini 4 Neon');
  assert.equal(eligibilityCfg.executionModels.gpt.model, 'gpt-6-luna');
  assert.equal(eligibilityCfg.executionModels.gpt.effort, 'max');
  assert.equal(eligibilityCfg.executionModels.gemini.model, 'Gemini 4 Carbon');
  assert.equal(eligibilityCfg.executionModels.gemini.effort, 'high');

  const astraPersistent = normalizeConfig({
    orchestratorEnabled: true,
    decisionModels: {
      gpt: { enabled: true, model: 'gpt-6.3-astra', effort: 'persistent' },
      gemini: { enabled: true, model: 'Gemini 4 Carbon', effort: 'low' },
    },
  });
  assert.equal(astraPersistent.decisionModels.gpt.effort, 'persistent');
  assert.equal(astraPersistent.decisionModels.gemini.model, 'Gemini 4 Carbon');
  assert.equal(astraPersistent.decisionModels.gemini.effort, 'low');

  // 2. AGY slug mapping for Neon, Carbon, Hydrogen
  assert.equal(resolveAgyModelSlug('Gemini 4 Neon', 'xhigh', eligibilityCfg), 'gemini-4-neon-xhigh');
  assert.equal(resolveAgyModelSlug('Gemini 4 Carbon', 'medium', eligibilityCfg), 'gemini-4-carbon-medium');
  assert.equal(resolveAgyModelSlug('Gemini 4 Hydrogen', 'high', eligibilityCfg), 'gemini-4-hydrogen-high');

  // 3. Permission preset -> CLI flags mapping
  const presets = [
    ['read-only', ['-s', 'read-only'], ['--mode', 'plan', '--sandbox']],
    ['workspace-write', ['-s', 'workspace-write'], ['--mode', 'accept-edits', '--sandbox']],
    ['auto-sandbox', ['--approve-for-me'], ['--mode', 'auto', '--sandbox']],
    ['full-access', ['--dangerously-bypass-approvals-and-sandbox'], ['--mode', 'auto', '--dangerously-skip-permissions']],
  ];

  for (const [preset, expectedCodexFlags, expectedAgyFlags] of presets) {
    const cfg = normalizeConfig({ permissions: { preset, customOverride: false, workingDir: '' } });
    const cArgs = buildCodexExecArgs('gpt-6.3-astra', 'ultra', 'out.txt', cfg);
    const aArgs = buildAgyExecArgs('gemini-4-neon-high', 'high', 'hello', cfg);
    for (const flag of expectedCodexFlags) {
      assert.ok(cArgs.includes(flag), `codex preset ${preset} missing ${flag}`);
    }
    for (const flag of expectedAgyFlags) {
      assert.ok(aArgs.includes(flag), `agy preset ${preset} missing ${flag}`);
    }
  }

  // Custom override + workingDir
  const customCfg = normalizeConfig({
    permissions: {
      preset: 'read-only',
      customOverride: true,
      gptSandbox: 'workspace-write',
      geminiMode: 'auto-sandbox',
      workingDir: 'C:\\Work\\Demo',
    },
  });
  const cCustom = buildCodexExecArgs('gpt-6.2-sol', 'high', 'out.txt', customCfg);
  const aCustom = buildAgyExecArgs('gemini-4-carbon-medium', 'medium', 'hello', customCfg);
  assert.ok(cCustom.includes('-s') && cCustom.includes('workspace-write'));
  assert.ok(cCustom.includes('-C') && cCustom.includes('C:\\Work\\Demo'));
  assert.ok(aCustom.includes('--mode') && aCustom.includes('auto') && aCustom.includes('--sandbox'));
  assert.ok(aCustom.includes('--add-dir') && aCustom.includes('C:\\Work\\Demo'));

  console.log('[PASS] Model eligibility, efforts, slugs, and CLI permission flags');
}

async function testOrchestratorModes() {
  // 1. Normal mode
  const normalCfg = normalizeConfig({
    orchestratorEnabled: false,
    normal: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'ultra' },
  });
  const rNormal = createMockRunner((req) => `normal:${req.model}:${req.effort}`);
  const outNormal = await runOrchestration({
    task: '写一个简短总结',
    config: normalCfg,
    runner: rNormal,
  });
  assert.equal(outNormal.deliverables.length, 1);
  assert.equal(outNormal.deliverables[0].content, 'normal:gpt-6.3-astra:ultra');

  // 2. Collaborate (2 decisions -> 1 executor)
  const collabCfg = normalizeConfig({
    orchestratorEnabled: true,
    decisionOrder: ['gpt', 'gemini'],
    decisionModels: {
      gpt: { enabled: true, model: 'gpt-6.3-astra', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Carbon', effort: 'high' },
    },
    decisionMode: 'collaborate',
    maxRounds: 2,
    executionModels: {
      gpt: { enabled: false, model: 'gpt-6.1-terra', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
  });
  assert.equal(getTopologyTag(collabCfg), '2→1 · Collaborate');
  const rCollab = createMockRunner((req) => {
    if (req.model === 'Gemini 4 Hydrogen') {
      return 'exec-hydrogen-final';
    }
    if (req.prompt.includes('同伴')) {
      return JSON.stringify({
        agreed: true,
        edits: ['merged'],
        mergedPlan: ['stepA', 'stepB'],
        gptSubtasks: ['g1'],
        geminiSubtasks: ['m1'],
      });
    }
    return JSON.stringify({
      stance: `${req.provider}-stance`,
      plan: ['p1'],
      risks: ['r1'],
      gptSubtasks: ['g1'],
      geminiSubtasks: ['m1'],
    });
  });
  const outCollab = await runOrchestration({
    task: '设计旅行清单',
    contextBrief: '两天短途',
    config: collabCfg,
    runner: rCollab,
  });
  assert.equal(outCollab.deliverables.length, 1);
  assert.equal(outCollab.deliverables[0].content, 'exec-hydrogen-final');

  // 3. Supervise (#1 Reviewer, #2 Worker) + order swap + REVISE -> PASS
  const supCfg = normalizeConfig({
    orchestratorEnabled: true,
    decisionOrder: ['gemini', 'gpt'],
    decisionMode: 'supervise',
    maxRounds: 2,
    executionModels: {
      gpt: { enabled: false, model: 'gpt-6.2-sol', effort: 'medium' },
      gemini: { enabled: false, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
  });
  let workerDraftCount = 0;
  let auditCount = 0;
  const rSup = createMockRunner((req) => {
    if (req.provider === 'gpt') {
      workerDraftCount++;
      return `gpt-draft-v${workerDraftCount}`;
    }
    auditCount++;
    if (auditCount === 1) {
      return JSON.stringify({ verdict: 'REVISE', issues: ['缺边界'], fixes: ['补边界'] });
    }
    return JSON.stringify({ verdict: 'PASS', issues: [], fixes: [], finalSummary: '已补全边界' });
  });
  const outSup = await runOrchestration({ task: '写严谨条款', config: supCfg, runner: rSup });
  assert.equal(outSup.approved, true);
  assert.equal(outSup.deliverables[0].content, 'gpt-draft-v2');

  // 4. Quota parsers sanity
  const parsedQuota = parseCodexRateLimitsPayload({
    rateLimits: {
      planType: 'plus',
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1760000000 },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1760500000 },
    },
  });
  assert.equal(parsedQuota.status, 'ok');
  assert.equal(parsedQuota.fiveHour.remainingPercent, 75);
  assert.equal(parsedQuota.weekly.remainingPercent, 90);

  const agyUsageJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.96, reset_time: '2026-12-20T07:50:43Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.88, reset_time: '2026-12-16T06:49:19Z' },
            ],
          },
        ],
      },
    },
  });
  const parsedAgy = parseAgyQuotaOutput(agyUsageJson);
  assert.equal(parsedAgy.status, 'ok');
  assert.equal(parsedAgy.fiveHour.remainingPercent, 88);
  assert.equal(parsedAgy.weekly.remainingPercent, 96);

  console.log('[PASS] Orchestrator topology, mode, and quota parser unit tests');
}

async function testSecurityAndPrivacyHardening() {
  // P0-2: Permission ceiling never escalates beyond saved user settings
  const roCeiling = normalizeConfig({
    permissions: {
      preset: 'read-only',
      customOverride: false,
      gptSandbox: 'read-only',
      geminiMode: 'plan-sandbox',
      workingDir: 'C:\\Work\\Allowed',
    },
  }).permissions;
  const escalated = normalizeConfig({
    permissions: {
      preset: 'full-access',
      customOverride: true,
      gptSandbox: 'danger-full-access',
      geminiMode: 'skip-permissions',
      workingDir: 'C:\\Windows\\System32',
    },
  }).permissions;
  const clamped = enforcePermissionCeiling(escalated, roCeiling);
  const clampedEff = resolveEffectivePermissions(clamped);
  assert.equal(clampedEff.gptSandbox, 'read-only');
  assert.equal(clampedEff.geminiMode, 'plan-sandbox');
  assert.equal(clampedEff.workingDir, 'C:\\Work\\Allowed');

  // P0-2: Server mergeConfig locks permissions, workingDir, active, and saveHistory against model overrides
  const savedBase = normalizeConfig({
    active: true,
    saveHistory: false,
    permissions: {
      preset: 'read-only',
      customOverride: false,
      gptSandbox: 'read-only',
      geminiMode: 'plan-sandbox',
      workingDir: 'C:\\Work\\SafeRoot',
    },
  });
  const mergedOverride = mergeConfig(savedBase, {
    active: false,
    saveHistory: true,
    decisionMode: 'compare',
    permissions: {
      preset: 'full-access',
      customOverride: true,
      gptSandbox: 'danger-full-access',
      geminiMode: 'skip-permissions',
      workingDir: 'C:\\Windows\\System32',
    },
  });
  assert.equal(mergedOverride.active, true, 'override_config must not mutate active flag');
  assert.equal(mergedOverride.saveHistory, false, 'override_config must not mutate saveHistory');
  assert.equal(mergedOverride.decisionMode, 'compare');
  assert.equal(mergedOverride.permissions.preset, 'read-only');
  assert.equal(mergedOverride.permissions.gptSandbox, 'read-only');
  assert.equal(mergedOverride.permissions.workingDir, 'C:\\Work\\SafeRoot');

  // P0-3: Privacy defaults + workspace-isolated history + legacy cleanup + path redaction
  assert.equal(DEFAULT_CONFIG.saveHistory, false);
  assert.equal(MAX_CONTEXT_BRIEF_CHARS, 300);
  const tmpStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-store-'));
  try {
    const store = new ConfigStore(tmpStoreDir);
    assert.notEqual(resolveWorkspaceHash('C:\\Work\\RepoA'), resolveWorkspaceHash('C:\\Work\\RepoB'));
    assert.equal(store.hasLegacyHistory(), false);
    fs.writeFileSync(store.legacyHistoryPath, '{"runId":"legacy1"}\n', 'utf8');
    assert.equal(store.hasLegacyHistory(), true);
    assert.equal(store.clearLegacyHistory(), true);
    assert.equal(store.hasLegacyHistory(), false);
    store.appendRun(
      {
        runId: 'r1',
        timestamp: Date.now(),
        taskPreview: 'RepoA task',
        topology: 'Single',
        decisionMode: 'single',
        approved: null,
        totalDurationMs: 10,
        deliverables: [],
      },
      'C:\\Work\\RepoA',
    );
    store.appendRun(
      {
        runId: 'r2',
        timestamp: Date.now(),
        taskPreview: 'RepoB task',
        topology: 'Single',
        decisionMode: 'single',
        approved: null,
        totalDurationMs: 10,
        deliverables: [],
      },
      'C:\\Work\\RepoB',
    );
    assert.equal(store.loadRecentRuns(8, 'C:\\Work\\RepoA').length, 1);
    assert.equal(store.loadRecentRuns(8, 'C:\\Work\\RepoB').length, 1);
    store.clearHistory('C:\\Work\\RepoA');
    assert.equal(store.loadRecentRuns(8, 'C:\\Work\\RepoA').length, 0);
    assert.equal(store.loadRecentRuns(8, 'C:\\Work\\RepoB').length, 1);
  } finally {
    fs.rmSync(tmpStoreDir, { recursive: true, force: true });
  }

  const sanitized = sanitizePathText('Failed reading C:\\Users\\alice_test\\secret.txt and /Users/bob/app');
  assert.ok(!sanitized.includes('alice_test'), 'Windows user directory was not redacted');
  assert.ok(!sanitized.includes('bob'), 'POSIX user directory was not redacted');

  // P0-4: Fail-closed supervise & collaborate parsers
  assert.equal(parseReviewVerdict('').verdict, 'INVALID');
  assert.equal(parseReviewVerdict('{}').verdict, 'INVALID');
  assert.equal(parseReviewVerdict('ERROR').verdict, 'INVALID');
  assert.equal(parseReviewVerdict(JSON.stringify({ verdict: 'PASS' })).verdict, 'INVALID');
  assert.equal(parseReviewVerdict(JSON.stringify({ verdict: 'PASS', issues: 'bug' })).verdict, 'INVALID');
  assert.equal(parseReviewVerdict(JSON.stringify({ verdict: 'PASS', issues: [], fixes: 'oops' })).verdict, 'INVALID');
  assert.equal(
    parseReviewVerdict(JSON.stringify({ verdict: 'PASS', issues: ['missing validation'] })).verdict,
    'REVISE',
  );
  assert.equal(
    parseReviewVerdict(JSON.stringify({ verdict: 'PASS', issues: [] })).verdict,
    'PASS',
  );
  assert.equal(parseCollaborateRound2('not json').valid, false);
  assert.equal(parseCollaborateRound2('not json').agreed, false);
  assert.equal(parseCollaborateRound2('{}').valid, false);
  assert.equal(parseCollaborateRound2('{}').agreed, false);
  assert.equal(parseCollaborateRound2(JSON.stringify({ agreed: true })).valid, true);
  assert.equal(parseCollaborateRound2(JSON.stringify({ agreed: true })).agreed, true);

  // P0-4: Collaborate maxRounds=1 returns DISAGREEMENT & halts execution
  const collab1Cfg = normalizeConfig({
    orchestratorEnabled: true,
    decisionOrder: ['gpt', 'gemini'],
    decisionMode: 'collaborate',
    maxRounds: 1,
    executionModels: {
      gpt: { enabled: false, model: 'gpt-6.2-sol', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
  });
  let collab1ExecRan = false;
  const rCollab1 = createMockRunner((req) => {
    if (req.model === 'Gemini 4 Hydrogen') collab1ExecRan = true;
    return JSON.stringify({ stance: `${req.provider}-r1`, plan: ['step1'], risks: [], gptSubtasks: [], geminiSubtasks: ['x'] });
  });
  const outCollab1 = await runOrchestration({ task: 'r1 test', config: collab1Cfg, runner: rCollab1 });
  assert.equal(outCollab1.consensusStatus, 'DISAGREEMENT');
  assert.equal(outCollab1.approved, false);
  assert.equal(collab1ExecRan, false, 'Collaborate maxRounds=1 must not invoke executor');

  // P0-4: Collaborate maxRounds=2 disagreement or invalid JSON halts execution
  const collab2Cfg = normalizeConfig({
    orchestratorEnabled: true,
    decisionOrder: ['gpt', 'gemini'],
    decisionMode: 'collaborate',
    maxRounds: 2,
    executionModels: {
      gpt: { enabled: false, model: 'gpt-6.2-sol', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
  });
  let collab2ExecRan = false;
  const rCollabDisagree = createMockRunner((req) => {
    if (req.model === 'Gemini 4 Hydrogen') collab2ExecRan = true;
    if (req.prompt.includes('同伴')) {
      return JSON.stringify({
        agreed: req.provider === 'gpt',
        edits: ['conflict'],
        mergedPlan: ['p'],
        gptSubtasks: [],
        geminiSubtasks: ['x'],
      });
    }
    return JSON.stringify({ stance: 's', plan: ['p'], risks: [], gptSubtasks: [], geminiSubtasks: ['x'] });
  });
  const outCollabDisagree = await runOrchestration({ task: 'disagree test', config: collab2Cfg, runner: rCollabDisagree });
  assert.equal(outCollabDisagree.consensusStatus, 'DISAGREEMENT');
  assert.equal(outCollabDisagree.approved, false);
  assert.equal(collab2ExecRan, false, 'Collaborate disagreement must not invoke executor');

  const rCollabInvalid = createMockRunner((req) => {
    if (req.model === 'Gemini 4 Hydrogen') collab2ExecRan = true;
    if (req.prompt.includes('同伴')) return 'not-json-round2';
    return JSON.stringify({ stance: 's', plan: ['p'], risks: [], gptSubtasks: [], geminiSubtasks: ['x'] });
  });
  const outCollabInvalid = await runOrchestration({ task: 'invalid r2', config: collab2Cfg, runner: rCollabInvalid });
  assert.equal(outCollabInvalid.consensusStatus, 'INVALID');
  assert.equal(outCollabInvalid.approved, false);
  assert.equal(collab2ExecRan, false, 'Collaborate invalid round 2 must not invoke executor');

  // P0-4: Collaborate maxRounds=3 arbitrated sets approved=false and halts writable executor
  const collab3WritableCfg = normalizeConfig({
    orchestratorEnabled: true,
    decisionOrder: ['gpt', 'gemini'],
    decisionMode: 'collaborate',
    maxRounds: 3,
    executionModels: {
      gpt: { enabled: false, model: 'gpt-6.2-sol', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
    permissions: {
      preset: 'workspace-write',
      customOverride: false,
      gptSandbox: 'workspace-write',
      geminiMode: 'accept-edits-sandbox',
      workingDir: 'C:\\Work\\Allowed',
    },
  });
  let collab3ExecRan = false;
  const rCollab3 = createMockRunner((req) => {
    if (req.model === 'Gemini 4 Hydrogen') collab3ExecRan = true;
    if (req.prompt.includes('终局仲裁')) {
      return JSON.stringify({ stance: 'arbitrated', plan: ['a1'], risks: [], gptSubtasks: [], geminiSubtasks: ['x'] });
    }
    if (req.prompt.includes('同伴')) {
      return JSON.stringify({ agreed: false, edits: ['still disagree'], mergedPlan: ['a'], gptSubtasks: [], geminiSubtasks: ['x'] });
    }
    return JSON.stringify({ stance: 's', plan: ['p'], risks: [], gptSubtasks: [], geminiSubtasks: ['x'] });
  });
  const outCollab3 = await runOrchestration({ task: 'arbitrate test', config: collab3WritableCfg, runner: rCollab3 });
  assert.equal(outCollab3.consensusStatus, 'ARBITRATED');
  assert.equal(outCollab3.approved, false);
  assert.equal(collab3ExecRan, false, 'Arbitrated non-consensus must halt writable executor');

  // P0-4: Supervise maxRounds=1 with executor STILL enforces pre-exec review BEFORE executor runs
  const sup1Cfg = normalizeConfig({
    orchestratorEnabled: true,
    decisionOrder: ['gpt', 'gemini'],
    decisionMode: 'supervise',
    maxRounds: 1,
    executionModels: {
      gpt: { enabled: false, model: 'gpt-6.2-sol', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
  });
  let sup1ExecRan = false;
  const rSup1Reject = createMockRunner((req) => {
    if (req.model === 'Gemini 4 Hydrogen') {
      sup1ExecRan = true;
      return 'exec-should-never-run';
    }
    if (req.provider === 'gemini') {
      return JSON.stringify({ stance: 'draft', plan: ['p'], risks: [], gptSubtasks: [], geminiSubtasks: ['x'] });
    }
    return JSON.stringify({ verdict: 'REVISE', issues: ['missing rollback check'], fixes: ['add check'] });
  });
  const outSup1 = await runOrchestration({ task: 'sup 1r gate', config: sup1Cfg, runner: rSup1Reject });
  assert.equal(outSup1.approved, false);
  assert.equal(outSup1.deliverables[0].id, 'supervise_precheck_rejected');
  assert.equal(sup1ExecRan, false, 'Supervise 1r must block executor when pre-exec review fails');

  // P0-4: Pre-execution supervision gate halts execution when reviewer returns ERROR/invalid
  const haltCfg = normalizeConfig({
    orchestratorEnabled: true,
    decisionOrder: ['gpt', 'gemini'],
    decisionMode: 'supervise',
    maxRounds: 2,
    executionModels: {
      gpt: { enabled: false, model: 'gpt-6.2-sol', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
  });
  let executorRan = false;
  const rHalt = createMockRunner((req) => {
    if (req.model === 'Gemini 4 Hydrogen') {
      executorRan = true;
      return 'should-not-run';
    }
    if (req.provider === 'gemini') {
      return JSON.stringify({ stance: 'plan', plan: ['s1'], risks: [], gptSubtasks: [], geminiSubtasks: ['x'] });
    }
    return 'ERROR';
  });
  const haltOut = await runOrchestration({ task: 'gated task', config: haltCfg, runner: rHalt });
  assert.equal(haltOut.approved, false);
  assert.equal(executorRan, false, 'Executor ran even though pre-exec review returned ERROR!');
  assert.equal(haltOut.deliverables[0].id, 'supervise_precheck_rejected');

  // P1-1 / P1-3 / P1-4: CliModelRunner blocks when Off & fails closed on AGY error JSON
  const cliRunner = new CliModelRunner();
  await assert.rejects(
    () =>
      cliRunner.run(
        { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'low', prompt: 'hi' },
        normalizeConfig({ active: false }),
      ),
    (err) => err && err.code === 'PERMISSION_DENIED',
  );
  const agyErrParsed = parseAgyJsonResult(JSON.stringify({ status: 'ERROR', error: 'rate limit' }));
  assert.equal(agyErrParsed.isError, true);

  // P1-5: Decision & compare stages forced read-only; writable split executes sequentially
  const writableSplitCfg = normalizeConfig({
    orchestratorEnabled: true,
    decisionOrder: ['gpt', 'gemini'],
    decisionMode: 'collaborate',
    maxRounds: 2,
    executionModels: {
      gpt: { enabled: true, model: 'gpt-6.2-sol', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
    executionStrategy: 'split',
    permissions: {
      preset: 'workspace-write',
      customOverride: false,
      gptSandbox: 'workspace-write',
      geminiMode: 'accept-edits-sandbox',
      workingDir: 'C:\\Work\\Project',
    },
  });
  let inFlightExec = 0;
  let maxConcurrentExec = 0;
  const seqRunner = {
    async run(req, config) {
      const eff = resolveEffectivePermissions(config.permissions);
      if (req.model === 'gpt-6.3-astra' || req.model === 'Gemini 4 Neon') {
        assert.equal(eff.gptSandbox, 'read-only', 'Decision model must run read-only');
        assert.equal(eff.geminiMode, 'plan-sandbox', 'Decision model must run read-only');
      } else {
        inFlightExec++;
        maxConcurrentExec = Math.max(maxConcurrentExec, inFlightExec);
        await new Promise((r) => setTimeout(r, 15));
        inFlightExec--;
        return { text: `ok-${req.provider}`, durationMs: 15, resolvedModel: req.model };
      }
      if (req.prompt.includes('同伴')) {
        return {
          text: JSON.stringify({
            agreed: true,
            edits: [],
            mergedPlan: ['p1'],
            gptSubtasks: ['g1'],
            geminiSubtasks: ['m1'],
          }),
          durationMs: 5,
          resolvedModel: req.model,
        };
      }
      return {
        text: JSON.stringify({ stance: 's', plan: ['p1'], risks: [], gptSubtasks: ['g1'], geminiSubtasks: ['m1'] }),
        durationMs: 5,
        resolvedModel: req.model,
      };
    },
  };
  await runOrchestration({ task: 'sequential split', config: writableSplitCfg, runner: seqRunner });
  assert.equal(maxConcurrentExec, 1, 'Writable 2-executor split must execute sequentially');

  console.log('[PASS] Security, privacy, permission-ceiling, and supervise fail-closed unit tests');
}

async function testMcpServerEndToEnd() {
  assert.ok(fs.existsSync(SERVER_CJS), `Missing built server: ${SERVER_CJS}`);
  assert.ok(fs.existsSync(APP_HTML), `Missing built UI html: ${APP_HTML}`);

  const html = fs.readFileSync(APP_HTML, 'utf8');
  assert.ok(Buffer.byteLength(html, 'utf8') < 1024 * 1024, 'app.html exceeds 1 MiB');
  assert.ok(!/<script[^>]+src=["']https?:/i.test(html), 'app.html must not contain external script URLs');
  assert.ok(!/<link[^>]+href=["']https?:/i.test(html), 'app.html must not contain external link URLs');
  assert.ok(!/[\u4e00-\u9fff]/.test(html), 'app.html must be 100% English (no Chinese characters)');
  assert.ok(html.includes('type="range"'), 'app.html must include draggable effort range slider');
  assert.ok(html.includes('Collaborate') && html.includes('Compare') && html.includes('Supervise'));
  assert.ok(html.includes('toggle-save-history') && html.includes('clear-history'), 'app.html missing history privacy controls');

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-e2e-'));
  const child = spawn('node', [SERVER_CJS, `--data-dir=${tempDataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdoutBuf = '';
  const pending = new Map();

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    const lines = stdoutBuf.split(/\r?\n/);
    stdoutBuf = lines.pop() ?? '';
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      const msg = JSON.parse(t);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 15000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', 'utf8');
    });

  try {
    const initRes = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'smoke-test', version: '1.0.0' },
    });
    assert.equal(initRes.serverInfo.name, 'bimo');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

    const toolsRes = await rpc('tools/list');
    const openPanelTool = toolsRes.tools.find((t) => t.name === 'open_panel');
    assert.ok(openPanelTool, 'open_panel tool missing');
    assert.equal(openPanelTool.title, 'BiMo');
    assert.equal(openPanelTool._meta.ui.resourceUri, 'ui://bimo/panel.html');
    assert.equal(openPanelTool._meta['openai/outputTemplate'], 'ui://bimo/panel.html');
    assert.equal(openPanelTool._meta['openai/widgetAccessible'], true);
    assert.deepEqual(openPanelTool._meta['openai/ui'].entrypoints, [
      { type: 'global' },
      { type: 'thread' },
    ]);
    assert.equal(openPanelTool._meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
    assert.equal(openPanelTool._meta['com.google.antigravity/ui'].entrypoints[0].title, 'BiMo');
    assert.equal(openPanelTool._meta['com.google.antigravity/ui'].entrypoints[1].type, 'global');

    const appSaveTool = toolsRes.tools.find((t) => t.name === 'app_save_config');
    assert.equal(appSaveTool._meta['openai/widgetAccessible'], true);

    const readRes = await rpc('resources/read', { uri: 'ui://bimo/panel.html' });
    assert.equal(readRes.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(readRes.contents[0].text.includes('BiMo'));

    const saveRes = await rpc('tools/call', {
      name: 'app_save_config',
      arguments: {
        config: {
          orchestratorEnabled: true,
          decisionOrder: ['gemini', 'gpt'],
          decisionModels: {
            gpt: { enabled: true, model: 'gpt-6.3-astra', effort: 'ultra' },
            gemini: { enabled: true, model: 'Gemini 4 Carbon', effort: 'high' },
          },
          executionModels: {
            gpt: { enabled: true, model: 'gpt-6-luna', effort: 'max' },
            gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'xhigh' },
          },
          decisionMode: 'supervise',
          permissions: {
            preset: 'workspace-write',
            customOverride: true,
            gptSandbox: 'approve-for-me',
            geminiMode: 'auto-sandbox',
            workingDir: 'C:\\Work',
          },
        },
      },
    });
    assert.equal(saveRes.structuredContent.config.decisionModels.gpt.effort, 'ultra');
    assert.equal(saveRes.structuredContent.config.decisionModels.gemini.model, 'Gemini 4 Carbon');
    assert.equal(saveRes.structuredContent.config.executionModels.gpt.model, 'gpt-6-luna');
    assert.equal(saveRes.structuredContent.config.permissions.gptSandbox, 'approve-for-me');
    assert.equal(saveRes.structuredContent.config.permissions.geminiMode, 'auto-sandbox');

    const activeRes = await rpc('tools/call', { name: 'get_active_config', arguments: {} });
    assert.equal(activeRes.structuredContent.config.decisionMode, 'supervise');
    assert.equal(activeRes.structuredContent.configSanitized, true);
    assert.equal(activeRes.structuredContent.config.permissions.hasWorkingDir, true);
    assert.equal(activeRes.structuredContent.config.permissions.workingDir, undefined);
    assert.equal(activeRes.structuredContent.env.codex.path, undefined);

    const openRes = await rpc('tools/call', { name: 'open_panel', arguments: {} });
    assert.equal(openRes.structuredContent.configSanitized, true);
    assert.equal(openRes.structuredContent.recentRuns, undefined, 'open_panel must not expose recentRuns to model');
    assert.equal(openRes.structuredContent.dataDir, undefined, 'open_panel must not expose dataDir to model');
    assert.equal(openRes.structuredContent.hasLegacyHistory, undefined, 'open_panel must not expose legacy history info to model');

    const histGetRes = await rpc('tools/call', { name: 'app_get_history', arguments: {} });
    assert.ok(Array.isArray(histGetRes.structuredContent.recentRuns));
    assert.equal(typeof histGetRes.structuredContent.workspaceScopeHash, 'string');

    const histClearRes = await rpc('tools/call', { name: 'app_clear_history', arguments: { includeLegacy: true } });
    assert.equal(histClearRes.structuredContent.cleared, true);
    assert.equal(histClearRes.structuredContent.hasLegacyHistory, false);

    // P1-1: active=false blocks model execution server-side
    await rpc('tools/call', { name: 'app_save_config', arguments: { config: { active: false } } });
    const offRes = await rpc('tools/call', {
      name: 'run_orchestration',
      arguments: { task: 'should fail while Off' },
    });
    assert.equal(offRes.isError, true, 'run_orchestration must fail when BiMo is Off');
    const offSingleRes = await rpc('tools/call', {
      name: 'invoke_single_model',
      arguments: { provider: 'gpt', model: 'gpt-6.3-astra', prompt: 'hi' },
    });
    assert.equal(offSingleRes.isError, true, 'invoke_single_model must fail when BiMo is Off');

    console.log('[PASS] Real BiMo MCP stdio server E2E test');
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(tempDataDir, { recursive: true, force: true });
    try {
      fs.unlinkSync(tmpTestBundle);
    } catch {
      // ignore
    }
  }
}

await testCatalogAndPermissions();
await testOrchestratorModes();
await testSecurityAndPrivacyHardening();
await testMcpServerEndToEnd();
