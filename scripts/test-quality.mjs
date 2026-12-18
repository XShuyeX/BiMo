import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

const bundle = buildSync({
  stdin: {
    loader: 'ts',
    resolveDir: process.cwd(),
    contents: ['types', 'config-store', 'quality', 'controls', 'orchestrator', 'server']
      .map((name) => `export * from "./src/${name}.ts";`)
      .join('\n'),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  packages: 'external',
}).outputFiles[0].text;

const box = { exports: {} };
new Function('module', 'exports', 'require', '__dirname', bundle)(
  box,
  box.exports,
  createRequire(import.meta.url),
  process.cwd(),
);
const B = box.exports;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-quality-'));

try {
  // 1. Role prompts & rubric reach BOTH creator and reviewer stages via Session.run
  const store = new B.ConfigStore(tmpRoot);
  store.saveConfig({ active: true });
  const cfg = B.normalizeConfig({ active: true });
  const seenPrompts = [];
  const innerRunner = {
    async run(req) {
      seenPrompts.push({ provider: req.provider, stage: req.stage, prompt: req.prompt });
      return { text: 'ok', durationMs: 5, resolvedModel: req.model };
    },
  };
  const session = new B.Session(
    store,
    B.policy({
      conciseness: 'concise',
      gptRolePrompt: 'CUSTOM_GPT_RULE',
      geminiRolePrompt: 'CUSTOM_GEMINI_RULE',
      rubric: 'SHARED_CRITERIA_MARKER',
    }),
    innerRunner,
    'test-scope',
  );
  await session.run({ provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high', prompt: 'p1', stage: 'Draft' }, cfg, cfg);
  await session.run({ provider: 'gpt', model: 'gpt-6.3-astra', effort: 'high', prompt: 'p2', stage: 'Review plan' }, cfg, cfg);
  session.finish(true);

  assert.ok(seenPrompts[0].prompt.includes('CUSTOM_GEMINI_RULE'));
  assert.ok(seenPrompts[0].prompt.includes('SHARED_CRITERIA_MARKER'), 'Creator stage must receive shared rubric');
  assert.ok(seenPrompts[0].prompt.includes('Be concise and direct'));
  assert.ok(seenPrompts[1].prompt.includes('CUSTOM_GPT_RULE'));
  assert.ok(seenPrompts[1].prompt.includes('SHARED_CRITERIA_MARKER'), 'Reviewer stage must receive rubric');
  assert.ok(seenPrompts[1].prompt.includes('Creativity protection'));
  console.log('[PASS] Stage-aware role prompts, conciseness, creativity protection, and shared rubric');

  // 2. Severity grading & anti-exaggeration unverifiedClaims parser
  const minorOnlyRevise = JSON.stringify({
    verdict: 'REVISE',
    blockers: [],
    majors: [],
    minors: ['Prefer shorter intro phrasing'],
    unverifiedClaims: [],
    issues: ['Prefer shorter intro phrasing'],
    fixes: ['Shorten intro'],
  });
  const promoted = B.parseStructuredReviewVerdict(minorOnlyRevise, { severityGate: 'blockers_only' });
  assert.equal(promoted.verdict, 'PASS');
  assert.equal(promoted.promotedFromMinorOnly, true);
  assert.deepEqual(promoted.advisories, ['Prefer shorter intro phrasing']);

  const strictRejected = B.parseStructuredReviewVerdict(minorOnlyRevise, { severityGate: 'strict' });
  assert.equal(strictRejected.verdict, 'REVISE');

  const exagPass = JSON.stringify({
    verdict: 'PASS',
    blockers: [],
    majors: [],
    minors: [],
    unverifiedClaims: ['Claims 100% tested across macOS/Linux without running tests'],
    issues: [],
    fixes: [],
  });
  const exagBlocked = B.parseStructuredReviewVerdict(exagPass, { severityGate: 'blockers_only', factVerification: true });
  assert.equal(exagBlocked.verdict, 'REVISE', 'unverifiedClaims must force REVISE even when verdict is PASS');

  // P1-5 regression: unclassified REVISE issues (empty blockers/majors/minors) must stay REVISE
  const unclassifiedRevise = JSON.stringify({
    verdict: 'REVISE',
    blockers: [],
    majors: [],
    minors: [],
    issues: ['SQL injection vulnerability in query builder'],
    fixes: ['Use parameterized queries'],
  });
  for (const gate of ['blockers_only', 'major_and_blockers', 'strict']) {
    const res = B.parseStructuredReviewVerdict(unclassifiedRevise, { severityGate: gate });
    assert.equal(res.verdict, 'REVISE', `Unclassified REVISE issue must not promote to PASS under ${gate}`);
    assert.ok(res.issues.includes('SQL injection vulnerability in query builder'));
  }

  // v2.0.3 regression: contradictory PASS + unclassified issues must force REVISE across all severity gates
  const contradictoryPass = JSON.stringify({
    verdict: 'PASS',
    blockers: [],
    majors: [],
    minors: [],
    issues: ['Missing auth check on webhook endpoint'],
    fixes: [],
  });
  for (const gate of ['blockers_only', 'major_and_blockers', 'strict']) {
    const res = B.parseStructuredReviewVerdict(contradictoryPass, { severityGate: gate });
    assert.equal(res.verdict, 'REVISE', `Contradictory PASS with unclassified issues must fail under ${gate}`);
    assert.ok(res.issues.includes('Missing auth check on webhook endpoint'));
  }
  const cleanMinorPass = B.parseStructuredReviewVerdict(
    JSON.stringify({ verdict: 'PASS', blockers: [], majors: [], minors: ['Minor wording polish'], issues: [], fixes: [] }),
    { severityGate: 'blockers_only' },
  );
  assert.equal(cleanMinorPass.verdict, 'PASS');
  console.log('[PASS] Severity gating & unverifiedClaims anti-exaggeration gate');

  // 3. Dual Supervise catches exaggeration in Supervise gate and halts on repeated identical blocker
  const superviseCfg = B.normalizeConfig({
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
  const exagSupRunner = {
    async run(req) {
      if (req.stage === 'Worker plan') {
        if (req.prompt.includes('Current executor output:') && !req.prompt.includes('Supervisor / reviewer feedback')) {
          return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 3, resolvedModel: req.model };
        }
        return { text: JSON.stringify({ action: 'EXECUTE', plan: ['draft report'], acceptanceCriteria: [], instructionForExecutor: 'summarize' }), durationMs: 3, resolvedModel: req.model };
      }
      if (req.stage === 'Worker execute') {
        return { text: 'Verified on all OSes with 100% pass.\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["draft"],"summary":"done"}<<<END_BIMO_HANDOFF>>>', durationMs: 4, resolvedModel: req.model };
      }
      if (req.stage === 'Supervise gate') {
        return {
          text: JSON.stringify({
            verdict: 'REVISE',
            blockers: ['Exaggerated cross-OS validation claim'],
            majors: [],
            minors: [],
            unverifiedClaims: ['Verified on all OSes with 100% pass'],
            issues: ['Remove overstated validation claim'],
            fixes: ['State clearly only local smoke check ran'],
          }),
          durationMs: 3,
          resolvedModel: req.model,
        };
      }
      throw new Error(`Unexpected stage ${req.stage}`);
    },
  };
  const exagRes = await B.runOrchestration({
    task: 'Summarize local plugin check',
    config: superviseCfg,
    runner: exagSupRunner,
    repeatLimit: 2,
    quality: { finalOutputReview: true, unifiedEditor: true, factVerification: true },
  });
  assert.equal(exagRes.approved, false);
  assert.equal(exagRes.factCheckPassed, false);
  assert.equal(exagRes.unifiedEdited, false);
  assert.ok(exagRes.qualityStats.exaggerationsCaught >= 2);
  console.log('[PASS] Dual Supervise gate blocks overstated execution');

  // 4. Dual Collaborate + Unified Editor repairs dropped facts & falls back on repeat failure
  const collabUnifyCfg = B.normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'collaborate',
    dualOrchestrator: {
      collaborate: {
        decisionA: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'high' },
        decisionB: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
        executor: { provider: 'gpt', model: 'gpt-6.1-terra', effort: 'medium' },
      },
    },
  });
  let repairVerifyAttempt = 0;
  const repairRunner = {
    async run(req) {
      if (req.stage === 'Relay execute') {
        return { text: 'Clean workflow. Constraint: Windows build >= 26100 required.\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["c"],"summary":"ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 2, resolvedModel: req.model };
      }
      const verifying = req.prompt.includes('last status=DONE');
      if (req.stage === 'Joint plan') {
        return {
          text: JSON.stringify(verifying ? { stance: 'accept', plan: [], risks: [], gptSubtasks: [], finalAnswer: 'ACCEPT' } : { stance: 's', plan: ['step1'], risks: [], gptSubtasks: ['g1'] }),
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      if (req.stage === 'Synthesize') {
        return {
          text: JSON.stringify(verifying ? { stance: 'verified', plan: [], gptSubtasks: [], approved: true, finalAnswer: 'ACCEPT' } : { stance: 's', plan: ['step1'], risks: [], gptSubtasks: ['g1'] }),
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      if (req.stage === 'Joint review') {
        const pid = req.prompt.match(/（版本 (prop_[a-f0-9]+)）/)[1];
        return { text: JSON.stringify({ proposalId: pid, agreed: true, edits: [], requiredChanges: [] }), durationMs: 2, resolvedModel: req.model };
      }
      if (req.stage === 'Unify output') {
        return {
          text: req.prompt.includes('Dropped fact:')
            ? 'Unified final: Clean workflow (Constraint: Windows build >= 26100 required).'
            : 'Unified draft missing build number.',
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      if (req.stage === 'Verify consistency') {
        repairVerifyAttempt++;
        if (repairVerifyAttempt === 1) {
          return {
            text: JSON.stringify({
              consistent: false,
              droppedFacts: ['Windows build >= 26100 required'],
              addedExaggerations: [],
              contradictions: [],
              fixes: ['Restore Windows build >= 26100 constraint'],
            }),
            durationMs: 2,
            resolvedModel: req.model,
          };
        }
        return {
          text: JSON.stringify({ consistent: true, droppedFacts: [], addedExaggerations: [], contradictions: [], fixes: [] }),
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      throw new Error(`Unexpected stage ${req.stage}`);
    },
  };
  const unifiedRes = await B.runOrchestration({
    task: 'Explain sandbox setup',
    config: collabUnifyCfg,
    runner: repairRunner,
    quality: { finalOutputReview: true, unifiedEditor: true, factVerification: true },
  });
  assert.equal(unifiedRes.approved, true);
  assert.equal(unifiedRes.unifiedEdited, true);
  assert.equal(unifiedRes.deliverables.length, 1);
  assert.ok(!unifiedRes.deliverables[0].content.includes('严谨逻辑与核心子任务'), 'Unified output must eliminate mechanical split headers');
  assert.ok(unifiedRes.deliverables[0].content.includes('26100'));
  assert.equal(unifiedRes.qualityStats.consistencyPassed, true);
  assert.equal(unifiedRes.qualityStats.consistencyRepaired, true);

  // Now force Verify consistency to ALWAYS fail -> must fail safe to verified pre-edit content
  const alwaysFailConsRunner = {
    async run(req) {
      if (req.stage === 'Verify consistency') {
        return {
          text: JSON.stringify({ consistent: false, droppedFacts: ['Missing constraint'], addedExaggerations: [], contradictions: [], fixes: [] }),
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      return repairRunner.run(req);
    },
  };
  const fallbackRes = await B.runOrchestration({
    task: 'Explain sandbox setup',
    config: collabUnifyCfg,
    runner: alwaysFailConsRunner,
    quality: { finalOutputReview: true, unifiedEditor: true, factVerification: true },
  });
  assert.equal(fallbackRes.unifiedEdited, false);
  assert.equal(fallbackRes.qualityStats.consistencyPassed, false);
  assert.ok(fallbackRes.deliverables[0].content.includes('Constraint: Windows build >= 26100 required'));
  assert.ok((fallbackRes.warnings ?? []).some((w) => w.includes('fact-consistency check')));
  console.log('[PASS] Unified Editor merge, consistency repair, and fail-safe rollback');

  // 5. Smart Auto-route (simple -> 1 call, complex/writable -> unchanged)
  let autoCalls = 0;
  const autoSimple = await B.runOrchestration({
    task: '17 + 26 等于几？只返回数字',
    config: collabUnifyCfg,
    runner: {
      async run(req) {
        autoCalls++;
        return { text: '43', durationMs: 2, resolvedModel: req.model };
      },
    },
    quality: { autoRoute: 'smart' },
  });
  assert.equal(autoCalls, 1);
  assert.equal(autoSimple.autoRouteDecision.tier, 'simple');
  assert.ok(autoSimple.autoRouteDecision.savedCalls > 0);
  const writableCheck = B.classifyTaskComplexity('hi', undefined, {
    ...collabUnifyCfg,
    permissions: { ...collabUnifyCfg.permissions, preset: 'workspace-write', gptSandbox: 'workspace-write' },
  });
  assert.equal(writableCheck.tier, 'complex');
  console.log('[PASS] Smart auto-route skips redundant calls on simple Q&A and protects writable tasks');

  // 6. Legacy Workspace v1.4.1 upgrade + invalid rejection + Balanced preset + QualityMetricsStore
  const scopeDir = path.join(tmpRoot, 'ws-compat');
  const wsHash = B.resolveWorkspaceHash(scopeDir);
  const legacyFile = path.join(tmpRoot, `controls-${wsHash}.json`);
  fs.writeFileSync(
    legacyFile,
    JSON.stringify({
      limits: { calls: 16, minutes: 15, quotaFloor: 0, repeatLimit: 3, rubric: '', retention: 0 },
      profiles: [],
    }),
    'utf8',
  );
  const ws = new B.Workspace(store, scopeDir);
  assert.equal(ws.limits.calls, 16);
  assert.equal(ws.limits.unifiedEditor, true);

  store.saveConfig({
    active: true,
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'collaborate',
    permissions: { preset: 'read-only', customOverride: false, gptSandbox: 'read-only', geminiMode: 'plan-sandbox', workingDir: scopeDir },
  });
  ws.change('balanced', '', {});
  const afterBalanced = store.loadConfig();
  assert.equal(afterBalanced.orchestratorTopology, 'dual');
  assert.equal(afterBalanced.dualSelectionMode, 'auto');
  assert.equal(afterBalanced.dualOrchestrator.supervise.supervisor.provider, 'gpt');
  assert.equal(afterBalanced.dualOrchestrator.supervise.planner.provider, 'gemini');
  assert.equal(afterBalanced.dualOrchestrator.supervise.executor.model, 'Gemini 4 Hydrogen');
  assert.equal(afterBalanced.permissions.workingDir, scopeDir, 'Balanced preset must keep workingDir untouched');
  assert.equal(ws.limits.repeatLimit, 2);
  assert.ok(ws.limits.rubric.includes('Never exaggerate'));

  const metrics = new B.QualityMetricsStore(tmpRoot, wsHash);
  metrics.recordRun(unifiedRes, [{ provider: 'gpt', elapsed: 10 }, { provider: 'gemini', elapsed: 20 }]);
  metrics.recordRun(autoSimple, [{ provider: 'gemini', elapsed: 5 }]);
  const summary = metrics.summarize();
  assert.equal(summary.runs, 2);
  assert.equal(summary.consistencyRepairs, 1);
  assert.ok(summary.autoRouteSavedCalls > 0);
  const rawMetrics = fs.readFileSync(metrics.file, 'utf8');
  assert.ok(!rawMetrics.includes('Explain sandbox setup'), 'Metrics store must never store prompts or outputs');
  metrics.reset();
  assert.equal(metrics.load().runs, 0);
  console.log('[PASS] Legacy v1.4.1 Workspace compat, Balanced preset, and privacy-safe QualityMetricsStore');

  // 7. Built UI HTML quality controls, v2.0.0 Native Relay controls, & 100% English check
  const appHtmlPath = path.join(process.cwd(), 'plugins', 'bimo', 'dist', 'app.html');
  const html = fs.readFileSync(appHtmlPath, 'utf8');
  assert.ok(!/[\u4e00-\u9fff]/.test(html), 'app.html must stay 100% English');
  for (const id of [
    'conciseness',
    'severityGate',
    'autoRoute',
    'gptRolePrompt',
    'geminiRolePrompt',
    'data-control="balanced"',
    'data-control="reset_metrics"',
    'adv-details',
    'Fast Q&amp;A',
    'set-orch-topology',
    'set-dual-selection',
    'interject-input',
    'Unlimited (0%)',
    'Single (1',
    'Dual Route',
  ]) {
    assert.ok(html.includes(id), `app.html missing expected UI control: ${id}`);
  }
  assert.ok(/Single \(1(?:→|\\u2192)1\)/.test(html), 'app.html missing Single (1->1) label');
  console.log('[PASS] app.html contains all v2.0.0 quality & relay controls and 0 CJK characters');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
