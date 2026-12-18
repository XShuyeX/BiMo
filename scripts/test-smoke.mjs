import { execFileSync } from 'node:child_process';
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
      export * from "./src/controls.ts";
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

const lib = await import((await import('node:url')).pathToFileURL(tmpTestBundle).href);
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
  encodeAgyTurn,
  parseAgyStream,
  parseReviewVerdict,
  parseCollaborateReview,
  parseCollaborateRound2,
  computeProposalId,
  hasSubstantiveProposal,
  MIN_SUPERVISE_EXEC_ROUNDS,
  enforcePermissionCeiling,
  resolveEffectivePermissions,
  sanitizePathText,
  parseAgyJsonResult,
  checkWindowsSandboxSupport,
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
    const aArgs = buildAgyExecArgs('gemini-4-neon-high', 'high', cfg);
    assert.equal(aArgs.includes('-p'),false);
    for (const flag of ['--input-format','--output-format']) {
      assert.equal(aArgs[aArgs.indexOf(flag)+1],'stream-json');
    }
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
  const aCustom = buildAgyExecArgs('gemini-4-carbon-medium', 'medium', customCfg);
  const content = 'first line\n审核 "quoted"';
  const frame = encodeAgyTurn(content);
  assert.deepEqual(JSON.parse(frame), {event:'user', message:{content}});
  assert.equal(frame.split('\n').length, 2);
  const done = '{"event":"result","result":{"status":"SUCCESS","response":"43"}}';
  assert.equal(parseAgyStream(frame + done).text,'43');
  assert.ok(parseAgyStream(frame).isError);
  assert.ok(parseAgyStream(done + '\n' + done).isError);
  assert.ok(parseAgyStream('{"event":"result","result":{"status":"ERROR","error":"failed"}}').isError);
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

  // 1.5 Native Relay topology tags & single 1->1 relay
  const singleCfg = normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'single',
    singleOrchestrator: {
      planner: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'medium' },
      executor: { provider: 'gpt', model: 'gpt-6.2-sol', effort: 'high' },
    },
  });
  assert.equal(getTopologyTag(singleCfg), 'Single · 1→1');
  let singleTurns = 0;
  const rSingle = createMockRunner((req) => {
    singleTurns++;
    if (req.stage === 'Relay plan') {
      if (req.prompt.includes('Current executor output:')) {
        return JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' });
      }
      return JSON.stringify({ action: 'EXECUTE', plan: ['implement step'], acceptanceCriteria: [], instructionForExecutor: 'run sol high' });
    }
    if (req.stage === 'Relay execute') {
      assert.equal(req.model, 'gpt-6.2-sol');
      assert.equal(req.effort, 'high');
      return 'single-sol-deliverable\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["step"],"summary":"ok"}<<<END_BIMO_HANDOFF>>>';
    }
    throw new Error(`Unexpected single stage ${req.stage}`);
  });
  const outSingle = await runOrchestration({ task: 'single relay check', config: singleCfg, runner: rSingle });
  assert.equal(outSingle.approved, true);
  assert.equal(outSingle.deliverables.length, 1);
  assert.equal(outSingle.deliverables[0].content, 'single-sol-deliverable');
  assert.equal(singleTurns, 3);

  // 2. Dual Collaborate (A+B jointly plan <-> C single executor, unbounded)
  const collabCfg = normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'collaborate',
    dualOrchestrator: {
      collaborate: {
        decisionA: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'medium' },
        decisionB: { provider: 'gemini', model: 'Gemini 4 Carbon', effort: 'high' },
        executor: { provider: 'gemini', model: 'Gemini 4 Hydrogen', effort: 'medium' },
      },
    },
  });
  assert.equal(getTopologyTag(collabCfg), 'Dual · Collaborate (2→1)');
  const rCollab = createMockRunner((req) => {
    if (req.stage === 'Relay execute') {
      return 'exec-hydrogen-final\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["all"],"summary":"done"}<<<END_BIMO_HANDOFF>>>';
    }
    const verifying = req.prompt.includes('last status=DONE');
    if (req.stage === 'Synthesize') {
      return JSON.stringify(
        verifying
          ? { stance: 'verified', plan: [], gptSubtasks: [], approved: true, finalAnswer: 'ACCEPT' }
          : { stance: 'unified-candidate', plan: ['stepA', 'stepB'], gptSubtasks: ['g1'] },
      );
    }
    if (req.stage === 'Joint review') {
      const pidMatch = req.prompt.match(/（版本 (prop_[a-f0-9]+)）/);
      return JSON.stringify({
        proposalId: pidMatch ? pidMatch[1] : '',
        agreed: true,
        edits: [],
        requiredChanges: [],
      });
    }
    return JSON.stringify(
      verifying
        ? { stance: 'accept', plan: [], risks: [], gptSubtasks: [], finalAnswer: 'ACCEPT' }
        : { stance: `${req.provider}-stance`, plan: ['p1'], risks: ['r1'], gptSubtasks: ['g1'] },
    );
  });
  const outCollab = await runOrchestration({
    task: '设计旅行清单',
    contextBrief: '两天短途',
    config: collabCfg,
    runner: rCollab,
  });
  assert.equal(outCollab.approved, true);
  assert.equal(outCollab.deliverables.length, 1);
  assert.equal(outCollab.deliverables[0].content, 'exec-hydrogen-final');

  // 3. Dual Supervise (A audits B<->b) with REVISE -> rework -> PASS
  const supCfg = normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'supervise',
    dualOrchestrator: {
      supervise: {
        supervisor: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
        planner: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'medium' },
        executor: { provider: 'gpt', model: 'gpt-6.2-sol', effort: 'high' },
      },
    },
  });
  let workerDraftCount = 0;
  let auditCount = 0;
  const rSup = createMockRunner((req) => {
    if (req.stage === 'Worker plan') {
      if (req.prompt.includes('Current executor output:') && !req.prompt.includes('Supervisor / reviewer feedback')) {
        return JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' });
      }
      return JSON.stringify({ action: 'EXECUTE', plan: ['draft clause'], acceptanceCriteria: [], instructionForExecutor: 'write clause' });
    }
    if (req.stage === 'Worker execute') {
      workerDraftCount++;
      return `gpt-draft-v${workerDraftCount}\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["draft"],"summary":"v"}<<<END_BIMO_HANDOFF>>>`;
    }
    if (req.stage === 'Supervise gate') {
      auditCount++;
      if (auditCount === 1) {
        return JSON.stringify({ verdict: 'REVISE', issues: ['缺边界'], fixes: ['补边界'] });
      }
      return JSON.stringify({ verdict: 'PASS', issues: [], fixes: [], finalSummary: '已补全边界' });
    }
    throw new Error(`Unexpected sup stage ${req.stage}`);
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
    lockOrchestration: false,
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
    assert.equal(await store.clearLegacyHistory(), true);
    assert.equal(store.hasLegacyHistory(), false);
    await store.appendRun(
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
    await store.appendRun(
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
    await store.clearHistory('C:\\Work\\RepoA');
    assert.equal(store.loadRecentRuns(8, 'C:\\Work\\RepoA').length, 0);
    assert.equal(store.loadRecentRuns(8, 'C:\\Work\\RepoB').length, 1);
  } finally {
    fs.rmSync(tmpStoreDir, { recursive: true, force: true });
  }

  // Corrupt config fails closed to active: false
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-corrupt-'));
  try {
    fs.writeFileSync(path.join(corruptDir, 'config.json'), '{broken json', 'utf8');
    const corruptStore = new ConfigStore(corruptDir);
    assert.equal(corruptStore.loadConfig().active, false, 'Corrupt config.json must fail closed to active: false');

    // P0-1: Clear legacy vs clear current separation at ConfigStore level
    const scopeCfg = corruptStore.saveConfig({ ...DEFAULT_CONFIG, saveHistory: true });
    assert.equal(scopeCfg.saveHistory, true);
    await corruptStore.appendRun(
      {
        runId: 'ws-run-1',
        timestamp: Date.now(),
        taskPreview: 'keep workspace history',
        topology: 'Normal',
        decisionMode: 'single',
        approved: true,
        totalDurationMs: 5,
        deliverables: [{ id: 'd1', title: 'D1', provider: 'gpt', model: 'gpt-6.3-astra', effort: 'low', durationMs: 5, content: 'ok' }],
      },
      'C:\\Work\\ScopedRepo',
    );
    fs.writeFileSync(path.join(corruptDir, 'history.jsonl'), '{"id":"legacy-1"}\n', 'utf8');
    assert.equal(corruptStore.hasLegacyHistory(), true);
    assert.equal(await corruptStore.clearLegacyHistory(), true);
    assert.equal(corruptStore.hasLegacyHistory(), false);
    assert.equal(corruptStore.loadRecentRuns(8, 'C:\\Work\\ScopedRepo').length, 1, 'clearLegacyHistory must not delete current workspace history');
  } finally {
    fs.rmSync(corruptDir, { recursive: true, force: true });
  }

  // P1-5: lockOrchestration prevents model override of mode/rounds/models
  const lockedBase = normalizeConfig({
    orchestratorEnabled: true,
    decisionMode: 'supervise',
    maxRounds: 5,
    lockOrchestration: true,
  });
  const lockedMerged = mergeConfig(lockedBase, {
    decisionMode: 'compare',
    maxRounds: 1,
    orchestratorEnabled: false,
  });
  assert.equal(lockedMerged.decisionMode, 'supervise');
  assert.equal(lockedMerged.maxRounds, 5);
  assert.equal(lockedMerged.orchestratorEnabled, true);
  const unlockedBase = normalizeConfig({ ...lockedBase, lockOrchestration: false });
  const unlockedMerged = mergeConfig(unlockedBase, { decisionMode: 'compare', maxRounds: 2 });
  assert.equal(unlockedMerged.decisionMode, 'compare');
  assert.equal(unlockedMerged.maxRounds, 2);

  // P1-4: Windows sandbox detection never fakes live "verified" from build alone
  const winSandbox = checkWindowsSandboxSupport();
  assert.notEqual(winSandbox.status, 'verified');
  assert.ok(['compatible', 'unknown', 'unsupported', 'non_windows'].includes(winSandbox.status));

  const sanitized = sanitizePathText('Failed reading C:\\Users\\alice_test\\secret.txt and /Users/bob/app');
  assert.ok(!sanitized.includes('alice_test'), 'Windows user directory was not redacted');
  assert.ok(!sanitized.includes('bob'), 'POSIX user directory was not redacted');

  // P0-4 & P0-3: Fail-closed supervise & shared-proposal collaborate parsers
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
  const emptyCard = { stance: 's', plan: [], risks: [], gptSubtasks: [], geminiSubtasks: [] };
  const sampleCard = { stance: 's', plan: ['step1'], risks: [], gptSubtasks: [], geminiSubtasks: ['x'] };
  const expectedPid = computeProposalId(sampleCard);
  assert.equal(hasSubstantiveProposal(emptyCard), false);
  assert.equal(hasSubstantiveProposal(sampleCard), true);
  assert.equal(parseCollaborateReview('not json', expectedPid).valid, false);
  assert.equal(parseCollaborateReview('{}', expectedPid).valid, false);
  assert.equal(parseCollaborateReview(JSON.stringify({ agreed: true }), expectedPid).valid, false, 'Bare {"agreed": true} without proposalId/edits must fail');
  assert.equal(parseCollaborateReview(JSON.stringify({ proposalId: 'prop_wrong', agreed: true, edits: [] }), expectedPid).valid, false);
  assert.equal(parseCollaborateReview(JSON.stringify({ proposalId: expectedPid, agreed: true, edits: [], requiredChanges: ['fix x'] }), expectedPid).agreed, false);
  assert.equal(parseCollaborateReview(JSON.stringify({ proposalId: expectedPid, agreed: true, edits: [] }), expectedPid).agreed, true);
  assert.equal(parseCollaborateRound2('not json').valid, false);
  assert.equal(parseCollaborateRound2('{}').valid, false);
  assert.equal(parseCollaborateRound2(JSON.stringify({ agreed: true, edits: [] })).valid, false, 'Empty agreed without mergedPlan/finalAnswer must fail');
  assert.equal(parseCollaborateRound2(JSON.stringify({ agreed: true, edits: [], mergedPlan: ['step1'] })).agreed, true);

  // P0-3: Collaborate shared-proposal consensus & circuit-breaker tests
  const extractPid = (prompt) => (prompt.match(/（版本 (prop_[a-f0-9]+)）/)?.[1] ?? '');

  // Collaborate agree -> C executes -> A+B verify PASS -> CONSENSUS, approved=true
  const collabDualCfg = normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'collaborate',
    dualOrchestrator: {
      collaborate: {
        decisionA: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'medium' },
        decisionB: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
        executor: { provider: 'gemini', model: 'Gemini 4 Hydrogen', effort: 'medium' },
      },
    },
  });
  let collabAgreeExecRan = false;
  const rCollabAgree = createMockRunner((req) => {
    if (req.stage === 'Relay execute') {
      collabAgreeExecRan = true;
      return 'exec-r1-agreed\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["c1"],"summary":"ok"}<<<END_BIMO_HANDOFF>>>';
    }
    const verifying = req.prompt.includes('last status=DONE');
    if (req.stage === 'Synthesize') {
      return JSON.stringify(
        verifying
          ? { stance: 'verified', plan: [], gptSubtasks: [], approved: true, finalAnswer: 'ACCEPT' }
          : { stance: 'merged', plan: ['p1'], gptSubtasks: ['x'] },
      );
    }
    if (req.stage === 'Joint review') {
      return JSON.stringify({ proposalId: extractPid(req.prompt), agreed: true, edits: [], requiredChanges: [] });
    }
    return JSON.stringify(
      verifying
        ? { stance: 'ok', plan: [], risks: [], gptSubtasks: [], finalAnswer: 'ACCEPT' }
        : { stance: `${req.provider}-r1`, plan: ['step1'], risks: [], gptSubtasks: ['x'] },
    );
  });
  const outCollabAgree = await runOrchestration({ task: 'collab agree test', config: collabDualCfg, runner: rCollabAgree });
  assert.equal(outCollabAgree.consensusStatus, 'CONSENSUS');
  assert.equal(outCollabAgree.approved, true);
  assert.ok(outCollabAgree.proposalId && outCollabAgree.proposalId.startsWith('prop_'));
  assert.equal(collabAgreeExecRan, true);

  // Repeated disagreement -> repeatLimit stops consensus loop -> DISAGREEMENT & halts Executor C
  let collabDisagreeExecRan = false;
  const rCollabDisagree = createMockRunner((req) => {
    if (req.stage === 'Relay execute') collabDisagreeExecRan = true;
    if (req.stage === 'Synthesize') {
      return JSON.stringify({ stance: 'merged', plan: ['step1'], gptSubtasks: ['x'] });
    }
    if (req.stage === 'Joint review') {
      return JSON.stringify({ proposalId: extractPid(req.prompt), agreed: false, edits: ['not ready'], requiredChanges: ['missing rollback'] });
    }
    return JSON.stringify({ stance: `${req.provider}-r1`, plan: ['step1'], risks: [], gptSubtasks: ['x'] });
  });
  const outCollabDisagree = await runOrchestration({
    task: 'disagree breaker test',
    config: collabDualCfg,
    runner: rCollabDisagree,
    repeatLimit: 2,
  });
  assert.equal(outCollabDisagree.consensusStatus, 'DISAGREEMENT');
  assert.equal(outCollabDisagree.approved, false);
  assert.equal(outCollabDisagree.roundsUsed, 2);
  assert.equal(collabDisagreeExecRan, false, 'Collaborate disagreement must not invoke executor');

  // Unbounded Collaborate resolves when agreement arrives on joint synthesis 3 -> CONSENSUS, approved=true
  let synthCount = 0;
  let reviewAttempt = 0;
  const rCollabConverge3 = createMockRunner((req) => {
    if (req.stage === 'Relay execute') {
      return 'exec-converged-v3\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["c"],"summary":"done"}<<<END_BIMO_HANDOFF>>>';
    }
    const verifying = req.prompt.includes('last status=DONE');
    if (req.stage === 'Synthesize') {
      synthCount++;
      return JSON.stringify(
        verifying
          ? { stance: 'verified', plan: [], gptSubtasks: [], approved: true, finalAnswer: 'ACCEPT' }
          : { stance: `merged-v${synthCount}`, plan: [`plan-v${synthCount}`], gptSubtasks: ['exec'] },
      );
    }
    if (req.stage === 'Joint review') {
      if (verifying) {
        return JSON.stringify({ proposalId: extractPid(req.prompt), agreed: true, edits: [], requiredChanges: [] });
      }
      const attempt = Math.ceil(++reviewAttempt / 2);
      const agreed = attempt >= 3;
      return JSON.stringify({
        proposalId: extractPid(req.prompt),
        agreed,
        edits: agreed ? [] : [`diff-r${attempt}`],
        requiredChanges: agreed ? [] : [`fix-r${attempt}`],
      });
    }
    return JSON.stringify(
      verifying
        ? { stance: 'ok', plan: [], risks: [], gptSubtasks: [], finalAnswer: 'ACCEPT' }
        : { stance: 's', plan: ['p'], risks: [], gptSubtasks: ['exec'] },
    );
  });
  const outCollabConverge3 = await runOrchestration({
    task: 'converge on 3rd review',
    config: collabDualCfg,
    runner: rCollabConverge3,
    repeatLimit: 5,
  });
  assert.equal(outCollabConverge3.consensusStatus, 'CONSENSUS');
  assert.equal(outCollabConverge3.approved, true);
  assert.equal(outCollabConverge3.deliverables[0].content, 'exec-converged-v3');

  // Collaborate invalid JSON in review -> INVALID, approved=false, executor NOT called
  let collabInvalidExecRan = false;
  const rCollabInvalid = createMockRunner((req) => {
    if (req.stage === 'Relay execute') collabInvalidExecRan = true;
    if (req.stage === 'Synthesize') {
      return JSON.stringify({ stance: 'merged', plan: ['p1'], gptSubtasks: ['x'] });
    }
    if (req.stage === 'Joint review') return 'not-json-round';
    return JSON.stringify({ stance: 's', plan: ['p'], risks: [], gptSubtasks: ['x'] });
  });
  const outCollabInvalid = await runOrchestration({
    task: 'invalid review',
    config: collabDualCfg,
    runner: rCollabInvalid,
    repeatLimit: 2,
  });
  assert.equal(outCollabInvalid.consensusStatus, 'INVALID');
  assert.equal(outCollabInvalid.approved, false);
  assert.equal(collabInvalidExecRan, false);

  // Dual Supervise: PASS on 3rd audit after rework; repeatLimit stops repeated identical REVISE; ERROR fails closed
  const supDualCfg = normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'supervise',
    dualOrchestrator: {
      supervise: {
        supervisor: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'high' },
        planner: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
        executor: { provider: 'gemini', model: 'Gemini 4 Hydrogen', effort: 'medium' },
      },
    },
  });
  let supGateCount = 0;
  let workerExecCalls = 0;
  const rSupEarly = createMockRunner((req) => {
    if (req.stage === 'Worker plan') {
      if (req.prompt.includes('Current executor output:') && !req.prompt.includes('Supervisor / reviewer feedback')) {
        return JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' });
      }
      return JSON.stringify({ action: 'EXECUTE', plan: ['step1'], acceptanceCriteria: [], instructionForExecutor: 'build' });
    }
    if (req.stage === 'Worker execute') {
      workerExecCalls++;
      return `worker-output-v${workerExecCalls}\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["x"],"summary":"ok"}<<<END_BIMO_HANDOFF>>>`;
    }
    supGateCount++;
    if (supGateCount < 3) {
      return JSON.stringify({ verdict: 'REVISE', issues: [`gap-${supGateCount}`], fixes: [`fix-${supGateCount}`] });
    }
    return JSON.stringify({ verdict: 'PASS', issues: [], fixes: [], finalSummary: 'passed on 3rd review' });
  });
  const outSupEarly = await runOrchestration({ task: 'sup 3r early', config: supDualCfg, runner: rSupEarly });
  assert.equal(outSupEarly.approved, true);
  assert.equal(outSupEarly.roundsUsed, 3);
  assert.equal(workerExecCalls, 3);
  assert.equal(outSupEarly.deliverables[0].content, 'worker-output-v3');

  const rSupExhaust = createMockRunner((req) => {
    if (req.stage === 'Worker plan') {
      if (req.prompt.includes('Current executor output:') && !req.prompt.includes('Supervisor / reviewer feedback')) {
        return JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' });
      }
      return JSON.stringify({ action: 'EXECUTE', plan: ['step1'], acceptanceCriteria: [], instructionForExecutor: 'build' });
    }
    if (req.stage === 'Worker execute') {
      return 'worker-final-attempt\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["x"],"summary":"ok"}<<<END_BIMO_HANDOFF>>>';
    }
    return JSON.stringify({ verdict: 'REVISE', issues: ['unresolved-risk'], fixes: ['fix-it'] });
  });
  const outSupExhaust = await runOrchestration({
    task: 'sup breaker',
    config: supDualCfg,
    runner: rSupExhaust,
    repeatLimit: 3,
  });
  assert.equal(outSupExhaust.approved, false);
  assert.equal(outSupExhaust.roundsUsed, 3);
  assert.ok(outSupExhaust.deliverables[0].content.includes('unresolved-risk'));

  // P0-4: Supervisor ERROR fails closed (never auto-approves)
  const rHalt = createMockRunner((req) => {
    if (req.stage === 'Worker plan') {
      if (req.prompt.includes('Current executor output:')) {
        return JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' });
      }
      return JSON.stringify({ action: 'EXECUTE', plan: ['s1'], acceptanceCriteria: [], instructionForExecutor: 'run' });
    }
    if (req.stage === 'Worker execute') {
      return 'worker-draft\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["s1"],"summary":"done"}<<<END_BIMO_HANDOFF>>>';
    }
    return 'ERROR';
  });
  const haltOut = await runOrchestration({ task: 'gated task', config: supDualCfg, runner: rHalt, repeatLimit: 2 });
  assert.equal(haltOut.approved, false);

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
  const agyPlainErr = parseAgyJsonResult('Error: unknown flag --sandbox-broken');
  assert.equal(agyPlainErr.isError, true, 'Plain-text CLI error output must fail closed');

  // P1-5: Decision stages stay read-only; writable Compare runs both branches in read-only isolation; C keeps contextBrief
  const writableCompareCfg = normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'compare',
    permissions: {
      preset: 'workspace-write',
      customOverride: false,
      gptSandbox: 'workspace-write',
      geminiMode: 'accept-edits-sandbox',
      workingDir: 'C:\\Work\\Project',
    },
  });
  let sawCompareContextBrief = false;
  const isoRunner = {
    async run(req, config) {
      const eff = resolveEffectivePermissions(config.permissions);
      assert.equal(eff.gptSandbox, 'read-only', 'Compare isolated branch must stay read-only');
      assert.equal(eff.geminiMode, 'plan-sandbox', 'Compare isolated branch must stay plan-sandbox');
      if (req.prompt.includes('KEEP_BRIEF_TOKEN')) sawCompareContextBrief = true;
      if (req.stage?.endsWith('plan')) {
        if (req.prompt.includes('Current executor output:')) {
          return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 5, resolvedModel: req.model };
        }
        return { text: JSON.stringify({ action: 'EXECUTE', plan: ['p'], acceptanceCriteria: [], instructionForExecutor: 'go' }), durationMs: 5, resolvedModel: req.model };
      }
      return { text: `ok-${req.stage}\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["c"],"summary":"ok"}<<<END_BIMO_HANDOFF>>>`, durationMs: 5, resolvedModel: req.model };
    },
  };
  const isoRes = await runOrchestration({
    task: 'compare isolated',
    contextBrief: 'KEEP_BRIEF_TOKEN',
    config: writableCompareCfg,
    runner: isoRunner,
  });
  assert.equal(isoRes.deliverables.length, 2);
  assert.equal(sawCompareContextBrief, true);
  assert.ok((isoRes.warnings ?? []).some((w) => w.includes('read-only isolation')));

  console.log('[PASS] Security, privacy, permission-ceiling, and supervise fail-closed unit tests');
}

async function testSessions() {
  const { Workspace, Session, estimate } = lib.default ?? lib;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-controls-'));
  try {
    const store = new ConfigStore(dir);
    const ws = new Workspace(store, 'first');
    ws.change('save','Study',{ calls: 1, minutes: 10, rubric: 'Check units' });
    assert.equal(new Workspace(store, 'first').limits.calls, 1);
    assert.equal(new Workspace(store, 'second').profiles.length, 0);
    const c = normalizeConfig({orchestratorEnabled:true, decisionMode:'collaborate', maxRounds:3});
    assert.equal(estimate(c), 11);
    const req = { stage:'Review plan', model:'demo', provider:'gpt', prompt:'test' };
    let hits = 0;
    const session = new Session(store, ws.limits, createMockRunner(r => {
      hits++;
      assert.ok(r.prompt.includes('Check units'));
      return 'OK';
    }), 'first');
    await session.run(req, c);
    await assert.rejects(session.run(req,c), /budget/);
    assert.equal(hits,1);
    const cancelled = new Session(store, ws.limits, { run(r) {
      return new Promise((_,fail) => r.signal.addEventListener('abort',()=>fail(r.signal.reason)));
    }}, 'first');
    const pending = cancelled.run(req,c);
    await new Promise(resolve => setImmediate(resolve));
    cancelled.stop();
    await assert.rejects(pending, /Cancelled/);
    assert.equal(cancelled.events[0].status, 'Stopped');
    console.log('[PASS] Profiles, estimates, call budget, reviewer rubric and cancellation');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}

async function testPreview() {
  const { Session, policy } = lib.default ?? lib;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo # preview '));
  try {
    const source = path.join(dir,'test project');
    fs.mkdirSync(source);
    const git = (...args)=>execFileSync('git',args,{cwd:source,windowsHide:true,stdio:'pipe'});
    git('init','-q');
    const file = path.join(source,'demo.txt');
    fs.writeFileSync(file,'before\n');
    git('add','demo.txt');
    git('-c','user.name=Test','-c','user.email=test@example.invalid','-c','commit.gpgsign=false',
      '-c','core.hooksPath=NUL','commit','-qm','snapshot');
    const store = new ConfigStore(path.join(dir,'data'));
    const record = {runId:'fixture', taskPreview:'private-test-note', timestamp:Date.now()-86400000*10};
    await store.appendRun(record,source);
    const raw = fs.readFileSync(store.getHistoryPath(source),'utf8');
    assert.ok(raw.startsWith('BIMO-DPAPI-1:') && !raw.includes(record.taskPreview));
    assert.equal(new ConfigStore(store.dataDir).loadRecentRuns(1,source)[0].runId,record.runId);
    await store.maintainHistory(source,7);
    assert.equal(store.getHistoryCount(source),0);
    const cfg = normalizeConfig({permissions:{preset:'workspace-write',workingDir:source}});
    let calls = 0;
    const mock = { async run(_, conf) {
      calls++;
      const copy = conf.permissions.workingDir;
      assert.notEqual(copy,source);
      fs.writeFileSync(path.join(copy,'demo.txt'),'after\n');
      fs.writeFileSync(path.join(copy,'new.txt'),'new\n');
      return {text:'OK',durationMs:1,resolvedModel:'fake'};
    }};
    const session = new Session(store,policy(),mock,'demo',undefined,source);
    const wait = session.run({provider:'gpt',prompt:'change demo',model:'mock'},cfg);
    assert.equal(calls,0);
    assert.throws(()=>session.approve('wrong token'),/expired/);
    session.approve(session.panel().approval.token);
    await wait;
    session.finish(true);
    const patch = session.panel().patch;
    assert.ok(patch.canApply && patch.diff.includes('+after'));
    assert.equal(fs.readFileSync(file,'utf8'),'before\n');
    assert.throws(()=>session.preview.change('apply','wrong digest'),/changed/);
    session.preview.change('apply',patch.digest);
    assert.match(fs.readFileSync(file,'utf8'),/^after/);
    const added = path.join(source,'new.txt');
    const bytes = fs.readFileSync(added);
    fs.writeFileSync(added,'user edit');
    assert.throws(()=>session.preview.change('undo',patch.digest),/changed/);
    fs.writeFileSync(added,bytes);
    session.preview.change('undo',patch.digest);
    assert.equal(fs.existsSync(added),false);
    assert.equal(git('status','--porcelain').toString(),'',git('status','--porcelain').toString() + git('diff').toString());
    console.log('[PASS] Windows DPAPI, expiry, approval, Git preview, guarded apply and undo');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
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
  assert.ok(html.includes('toggle-lock-orchestration'), 'app.html missing Lock routing control');
  assert.ok(html.includes('set-custom-rounds') && html.includes('max="10"'), 'app.html missing custom review rounds control (1-10)');

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-e2e-'));
  fs.writeFileSync(path.join(tempDataDir, 'history.jsonl'), '{"id":"legacy-e2e"}\n', 'utf8');
  const child = spawn(process.execPath, [SERVER_CJS, `--data-dir=${tempDataDir}`], {
    env: { SystemRoot: process.env.SystemRoot, PATH: tempDataDir, HOME: tempDataDir,
      USERPROFILE: tempDataDir, APPDATA: tempDataDir, LOCALAPPDATA: tempDataDir },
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
    assert.equal(histGetRes.structuredContent.hasLegacyHistory, true);

    const invalidClear = await rpc('tools/call', { name:'app_clear_history', arguments:{scope:'typo'} });
    assert.equal(invalidClear.isError,true);
    const oldClear = await rpc('tools/call', { name:'app_clear_history', arguments:{includeLegacy:true} });
    assert.equal(oldClear.structuredContent.scope,'legacy');
    assert.equal(oldClear.structuredContent.clearedCurrent,false);
    const control = (action,args={}) => rpc('tools/call',{ name:'app_controls',arguments:{action,...args} });
    const info = (await control('status')).structuredContent;
    assert.equal(info.limits.calls,24);
    assert.equal((await control('save',{key:'stale',limits:{calls:3}})).isError,true);
    const profile = await control('save',{key:info.key,name:'Demo',limits:{calls:9}});
    assert.equal(profile.structuredContent.limits.calls,9);
    assert.deepEqual(profile.structuredContent.profiles,['Demo']);
    const legacyClearRes = await rpc('tools/call', { name: 'app_clear_history', arguments: { scope: 'legacy' } });
    assert.equal(legacyClearRes.structuredContent.scope, 'legacy');
    assert.equal(legacyClearRes.structuredContent.legacyCleared, true);
    assert.equal(legacyClearRes.structuredContent.clearedCurrent, false);
    assert.equal(legacyClearRes.structuredContent.hasLegacyHistory, false);

    const histClearRes = await rpc('tools/call', { name: 'app_clear_history', arguments: { scope: 'current' } });
    assert.equal(histClearRes.structuredContent.scope, 'current');
    assert.equal(histClearRes.structuredContent.cleared, true);
    assert.equal(histClearRes.structuredContent.clearedCurrent, true);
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
await testSessions();
await testPreview();
await testMcpServerEndToEnd();
