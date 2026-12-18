import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const bundle = buildSync({
  stdin: {
    loader: 'ts',
    resolveDir: process.cwd(),
    contents: ['types', 'config-store', 'quality', 'controls', 'orchestrator', 'server', 'quota', 'runners']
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bimo-relay-test-'));

try {
  // 1. Single Orchestrator (1->1) dynamic HANDBACK relay (GPT-6.3 Astra medium <-> GPT-6.2 Sol high) + NEED_USER
  const singleGptGpt = B.normalizeConfig({
    active: true,
    orchestratorEnabled: true,
    orchestratorTopology: 'single',
    singleOrchestrator: {
      planner: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'medium' },
      executor: { provider: 'gpt', model: 'gpt-6.2-sol', effort: 'high' },
    },
  });
  let singleCycle = 0;
  const singleRelayRunner = {
    async run(req) {
      if (req.stage === 'Relay plan') {
        assert.equal(req.provider, 'gpt');
        assert.equal(req.model, 'gpt-6.3-astra');
        assert.equal(req.effort, 'medium');
        singleCycle++;
        if (singleCycle === 1) {
          return {
            text: JSON.stringify({
              action: 'EXECUTE',
              plan: ['Draft schema v1'],
              acceptanceCriteria: ['Include indexes'],
              instructionForExecutor: 'Implement initial schema draft',
            }),
            durationMs: 2,
            resolvedModel: req.model,
          };
        }
        if (singleCycle === 2) {
          assert.ok(req.prompt.includes('status=HANDBACK'), 'Planner must receive HANDBACK context');
          assert.ok(req.prompt.includes('SQLite vs Postgres?'), 'Planner must see decisionNeeded');
          return {
            text: JSON.stringify({
              action: 'EXECUTE',
              plan: ['Use SQLite WAL'],
              acceptanceCriteria: ['Local single-binary safe'],
              instructionForExecutor: 'Finalize using SQLite WAL mode',
            }),
            durationMs: 2,
            resolvedModel: req.model,
          };
        }
        assert.ok(req.prompt.includes('status=DONE'));
        return {
          text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }),
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      if (req.stage === 'Relay execute') {
        assert.equal(req.provider, 'gpt');
        assert.equal(req.model, 'gpt-6.2-sol');
        assert.equal(req.effort, 'high');
        if (!req.prompt.includes('Use SQLite WAL')) {
          return {
            text: 'Partial draft v1\n<<<BIMO_HANDOFF>>>{"status":"HANDBACK","completed":["table"],"blocker":"","decisionNeeded":"SQLite vs Postgres?","summary":"Need DB decision"}<<<END_BIMO_HANDOFF>>>',
            durationMs: 2,
            resolvedModel: req.model,
          };
        }
        return {
          text: 'Final deliverable with SQLite WAL\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["wal"],"summary":"Completed"}<<<END_BIMO_HANDOFF>>>',
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      throw new Error(`Unexpected stage ${req.stage}`);
    },
  };
  const outSingle = await B.runOrchestration({ task: 'Design local storage', config: singleGptGpt, runner: singleRelayRunner });
  assert.equal(outSingle.approved, true);
  assert.equal(outSingle.relayTurns, 5);
  assert.equal(outSingle.deliverables.length, 1);
  assert.equal(outSingle.deliverables[0].content, 'Final deliverable with SQLite WAL');

  // Cross-provider Single Relay (GPT->Gemini and Gemini->GPT) + NEED_USER
  const crossCfg = B.normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'single',
    singleOrchestrator: {
      planner: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
      executor: { provider: 'gpt', model: 'gpt-6.1-terra', effort: 'high' },
    },
  });
  const outNeedUser = await B.runOrchestration({
    task: 'Deploy to cloud',
    config: crossCfg,
    runner: {
      async run(req) {
        assert.equal(req.provider, 'gemini');
        return {
          text: JSON.stringify({
            action: 'NEED_USER',
            plan: [],
            acceptanceCriteria: [],
            instructionForExecutor: '',
            questionForUser: 'Which region should host the bucket?',
          }),
          durationMs: 1,
          resolvedModel: req.model,
        };
      },
    },
  });
  assert.equal(outNeedUser.approved, false);
  assert.equal(outNeedUser.needsUserInput?.question, 'Which region should host the bucket?');
  console.log('[PASS] Single 1->1 Native Relay (same-provider HANDBACK, cross-provider, NEED_USER)');

  // 2. Dual Collaborate (A + B <-> C): HANDBACK -> A+B jointly decide -> C DONE -> A+B approve -> 1 deliverable
  const collabCfg = B.normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'collaborate',
    dualOrchestrator: {
      collaborate: {
        decisionA: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'medium' },
        decisionB: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
        executor: { provider: 'gemini', model: 'Gemini 4 Hydrogen', effort: 'high' },
      },
    },
  });
  let cCalls = 0;
  const collabRelayRunner = {
    async run(req) {
      if (req.stage === 'Relay execute') {
        assert.equal(req.model, 'Gemini 4 Hydrogen');
        cCalls++;
        if (cCalls === 1) {
          return {
            text: 'Draft C1\n<<<BIMO_HANDOFF>>>{"status":"HANDBACK","completed":["p1"],"decisionNeeded":"Pick format A or B?","summary":"blocked on format"}<<<END_BIMO_HANDOFF>>>',
            durationMs: 2,
            resolvedModel: req.model,
          };
        }
        assert.ok(req.prompt.includes('Use Format B'), 'C must receive updated joint decision');
        return {
          text: 'Completed Deliverable in Format B\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["all"],"summary":"done"}<<<END_BIMO_HANDOFF>>>',
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      const isVerify = req.prompt.includes('last status=DONE') || req.prompt.includes('finished execution');
      const afterHandback = req.prompt.includes('status=HANDBACK');
      if (req.stage === 'Joint plan') {
        return {
          text: JSON.stringify(
            isVerify
              ? { stance: 'verified', plan: [], risks: [], gptSubtasks: [], finalAnswer: 'ACCEPT' }
              : afterHandback
                ? { stance: 'decide B', plan: ['Use Format B'], risks: [], gptSubtasks: ['render Format B'] }
                : { stance: 'init', plan: ['Step 1'], risks: [], gptSubtasks: ['draft output'] },
          ),
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      if (req.stage === 'Synthesize') {
        return {
          text: JSON.stringify(
            isVerify
              ? { stance: 'verified', plan: [], gptSubtasks: [], approved: true, finalAnswer: 'ACCEPT' }
              : afterHandback
                ? { stance: 'format-b', plan: ['Use Format B'], gptSubtasks: ['render Format B'] }
                : { stance: 'init', plan: ['Step 1'], gptSubtasks: ['draft output'] },
          ),
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      if (req.stage === 'Joint review') {
        const pid = req.prompt.match(/（版本 (prop_[a-f0-9]+)）/)?.[1] ?? '';
        return {
          text: JSON.stringify({ proposalId: pid, agreed: true, edits: [], requiredChanges: [] }),
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      throw new Error(`Unexpected collab stage ${req.stage}`);
    },
  };
  const outCollab = await B.runOrchestration({ task: 'Joint relay deliverable', config: collabCfg, runner: collabRelayRunner });
  assert.equal(outCollab.approved, true);
  assert.equal(outCollab.consensusStatus, 'CONSENSUS');
  assert.equal(cCalls, 2);
  assert.equal(outCollab.deliverables.length, 1);
  assert.equal(outCollab.deliverables[0].content, 'Completed Deliverable in Format B');
  console.log('[PASS] Dual Collaborate (A+B <-> C) HANDBACK relay & approval');

  // 3. Dual Compare ((A<->a) || (B<->b)): zero cross-branch leakage, writable read-only isolation, 2 outputs
  const compareCfg = B.normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'compare',
    permissions: {
      preset: 'workspace-write',
      customOverride: false,
      gptSandbox: 'workspace-write',
      geminiMode: 'accept-edits-sandbox',
      workingDir: 'C:\\Work\\CompareRepo',
    },
  });
  let branchARuns = 0;
  let branchBRuns = 0;
  const compareRunner = {
    async run(req, cfg) {
      const eff = B.resolveEffectivePermissions(cfg.permissions);
      assert.equal(eff.gptSandbox, 'read-only');
      assert.equal(eff.geminiMode, 'plan-sandbox');
      if (req.stage.startsWith('Branch A')) {
        assert.ok(!req.prompt.includes('SECRET_B_TOKEN'), 'Branch A must stay isolated from Branch B');
        if (req.stage === 'Branch A plan') {
          if (req.prompt.includes('status=DONE')) {
            return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 2, resolvedModel: req.model };
          }
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['a1'], acceptanceCriteria: [], instructionForExecutor: 'run A' }), durationMs: 2, resolvedModel: req.model };
        }
        branchARuns++;
        return { text: 'SECRET_A_TOKEN\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["a1"],"summary":"A ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 2, resolvedModel: req.model };
      }
      if (req.stage.startsWith('Branch B')) {
        assert.ok(!req.prompt.includes('SECRET_A_TOKEN'), 'Branch B must stay isolated from Branch A');
        if (req.stage === 'Branch B plan') {
          if (req.prompt.includes('status=DONE')) {
            return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 2, resolvedModel: req.model };
          }
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['b1'], acceptanceCriteria: [], instructionForExecutor: 'run B' }), durationMs: 2, resolvedModel: req.model };
        }
        branchBRuns++;
        return { text: 'SECRET_B_TOKEN\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["b1"],"summary":"B ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 2, resolvedModel: req.model };
      }
      throw new Error(`Unexpected compare stage ${req.stage}`);
    },
  };
  const outCompare = await B.runOrchestration({ task: 'Compare two architectures', config: compareCfg, runner: compareRunner });
  assert.equal(outCompare.approved, true);
  assert.equal(branchARuns, 1);
  assert.equal(branchBRuns, 1);
  assert.equal(outCompare.deliverables.length, 2);
  assert.equal(outCompare.deliverables[0].content, 'SECRET_A_TOKEN');
  assert.equal(outCompare.deliverables[1].content, 'SECRET_B_TOKEN');
  console.log('[PASS] Dual Compare isolated parallel relays (2 deliverables)');

  // 4. Dual Supervise (A audits B<->b): rework on feedback until A PASS
  const supCfg = B.normalizeConfig({
    orchestratorEnabled: true,
    orchestratorTopology: 'dual',
    dualSelectionMode: 'supervise',
  });
  let gateTry = 0;
  const supRunner = {
    async run(req) {
      if (req.stage === 'Worker plan') {
        if (req.prompt.includes('status=DONE') && !req.prompt.includes('Supervisor / reviewer feedback')) {
          return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 2, resolvedModel: req.model };
        }
        return { text: JSON.stringify({ action: 'EXECUTE', plan: ['implement'], acceptanceCriteria: [], instructionForExecutor: req.prompt.includes('add-tests') ? 'implement+tests' : 'implement-only' }), durationMs: 2, resolvedModel: req.model };
      }
      if (req.stage === 'Worker execute') {
        const hasTests = req.prompt.includes('implement+tests');
        return {
          text: `${hasTests ? 'verified-with-tests' : 'missing-tests-draft'}\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["impl"],"summary":"done"}<<<END_BIMO_HANDOFF>>>`,
          durationMs: 2,
          resolvedModel: req.model,
        };
      }
      if (req.stage === 'Supervise gate') {
        gateTry++;
        if (gateTry === 1) {
          return { text: JSON.stringify({ verdict: 'REVISE', issues: ['Missing unit tests'], fixes: ['add-tests'] }), durationMs: 2, resolvedModel: req.model };
        }
        assert.ok(req.prompt.includes('verified-with-tests'));
        return { text: JSON.stringify({ verdict: 'PASS', issues: [], fixes: [], finalSummary: 'LGTM' }), durationMs: 2, resolvedModel: req.model };
      }
      throw new Error(`Unexpected supervise stage ${req.stage}`);
    },
  };
  const outSup = await B.runOrchestration({ task: 'Audit fix', config: supCfg, runner: supRunner });
  assert.equal(outSup.approved, true);
  assert.equal(outSup.roundsUsed, 2);
  assert.equal(outSup.deliverables.length, 1);
  assert.equal(outSup.deliverables[0].content, 'verified-with-tests');
  console.log('[PASS] Dual Supervise unbounded B<->b rework loop -> PASS');

  // 5. selectDualModeFromPrompt auto routing & manual pin
  const autoCfg = B.normalizeConfig({ orchestratorEnabled: true, orchestratorTopology: 'dual', dualSelectionMode: 'auto' });
  assert.equal(B.selectDualModeFromPrompt('对比模式分析 SQLite vs Postgres', undefined, autoCfg).mode, 'compare');
  assert.equal(B.selectDualModeFromPrompt('Compare two frontend state libraries side-by-side', undefined, autoCfg).mode, 'compare');
  assert.equal(B.selectDualModeFromPrompt('请用监督模式审查这份部署脚本的安全漏洞', undefined, autoCfg).mode, 'supervise');
  assert.equal(B.selectDualModeFromPrompt('Review and audit auth token refresh', undefined, autoCfg).mode, 'supervise');
  assert.equal(
    B.selectDualModeFromPrompt(
      'Implement a new caching module',
      undefined,
      { ...autoCfg, permissions: { ...autoCfg.permissions, preset: 'workspace-write', gptSandbox: 'workspace-write' } },
    ).mode,
    'supervise',
  );
  assert.equal(B.selectDualModeFromPrompt('设计一个高可用任务队列架构方案', undefined, autoCfg).mode, 'collaborate');
  const pinnedCfg = B.normalizeConfig({ orchestratorEnabled: true, orchestratorTopology: 'dual', dualSelectionMode: 'compare' });
  assert.equal(B.selectDualModeFromPrompt('请审查安全漏洞', undefined, pinnedCfg).source, 'manual');
  assert.equal(B.selectDualModeFromPrompt('请审查安全漏洞', undefined, pinnedCfg).mode, 'compare');
  console.log('[PASS] Dual Auto prompt router & manual mode pin');

  // 6. Mid-run Interject: zero budget cost, reaches Single/Compare/Supervise, and works via MCP app_controls
  const store = new B.ConfigStore(tmpRoot);
  assert.equal(B.defaults.quotaFloor, 0);
  const sessInterject = new B.Session(store, B.policy({ calls: 2 }), {
    async run(req) {
      return { text: req.prompt, durationMs: 1, resolvedModel: req.model };
    },
  }, 'scope-interject');
  sessInterject.interject('Focus strictly on edge cases');
  sessInterject.interject('Use TypeScript interfaces');
  assert.equal(sessInterject.snapshot().queuedInterjections, 2);
  await sessInterject.run({ provider: 'gpt', model: 'gpt-6.3-astra', effort: 'low', prompt: 'p1', stage: 'Relay plan' }, singleGptGpt);
  await sessInterject.run({ provider: 'gpt', model: 'gpt-6.2-sol', effort: 'low', prompt: 'p2', stage: 'Relay execute' }, singleGptGpt);
  assert.equal(sessInterject.drainInterjections().length, 2, 'User interjections must not consume Max calls budget');
  sessInterject.finish(true);

  // Compare receives the same queued interjection independently on BOTH Branch A and Branch B
  const compareNotesSeen = { A: false, B: false };
  const compareQueue = ['KEEP_COMPAT_V2'];
  const outCmpInterject = await B.runOrchestration({
    task: 'Compare with interjection',
    config: { ...compareCfg, permissions: singleGptGpt.permissions },
    drainInterjections: () => compareQueue.splice(0, compareQueue.length),
    runner: {
      async run(req) {
        if (req.stage === 'Branch A plan') {
          if (req.prompt.includes('KEEP_COMPAT_V2')) compareNotesSeen.A = true;
          if (req.prompt.includes('status=DONE')) {
            return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 1, resolvedModel: req.model };
          }
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['a'], acceptanceCriteria: [], instructionForExecutor: 'a' }), durationMs: 1, resolvedModel: req.model };
        }
        if (req.stage === 'Branch B plan') {
          if (req.prompt.includes('KEEP_COMPAT_V2')) compareNotesSeen.B = true;
          if (req.prompt.includes('status=DONE')) {
            return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 1, resolvedModel: req.model };
          }
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['b'], acceptanceCriteria: [], instructionForExecutor: 'b' }), durationMs: 1, resolvedModel: req.model };
        }
        return { text: 'ok\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
      },
    },
  });
  assert.equal(compareNotesSeen.A, true, 'Branch A must see interjection');
  assert.equal(compareNotesSeen.B, true, 'Branch B must also see interjection');
  assert.equal(outCmpInterject.interjectionsApplied, 1);

  // MCP end-to-end app_controls interject during active run
  const origCliRun = B.CliModelRunner.prototype.run;
  store.saveConfig(singleGptGpt);
  let releaseExec;
  const execStarted = new Promise((res) => { releaseExec = res; });
  let releaseExecWait;
  const execGate = new Promise((res) => { releaseExecWait = res; });
  let mcpSawNote = false;
  B.CliModelRunner.prototype.run = async function (req) {
    if (req.stage === 'Relay plan') {
      if (req.prompt.includes('MCP_INJECTED_HINT')) mcpSawNote = true;
      if (req.prompt.includes('status=DONE')) {
        return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 1, resolvedModel: req.model };
      }
      return { text: JSON.stringify({ action: 'EXECUTE', plan: ['s'], acceptanceCriteria: [], instructionForExecutor: 'work' }), durationMs: 1, resolvedModel: req.model };
    }
    releaseExec();
    await execGate;
    return { text: 'mcp-relay-done\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["s"],"summary":"ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
  };
  const mcpServer = B.createBiMoServer(store);
  const [cT, sT] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(sT);
  const mcpClient = new Client({ name: 'relay-test', version: '2.0.0' });
  await mcpClient.connect(cT);
  try {
    const runPromise = mcpClient.callTool({ name: 'run_orchestration', arguments: { task: 'live interject test' } });
    await execStarted;
    const statusRes = await mcpClient.callTool({ name: 'app_controls', arguments: { action: 'status' } });
    const st = statusRes.structuredContent;
    assert.ok(st.session?.running);
    const injRes = await mcpClient.callTool({
      name: 'app_controls',
      arguments: { action: 'interject', key: st.key, id: st.session.id, message: 'MCP_INJECTED_HINT' },
    });
    assert.equal(injRes.structuredContent.session.queuedInterjections, 1);
    releaseExecWait();
    const runRes = await runPromise;
    assert.equal(runRes.isError, undefined);
    assert.equal(mcpSawNote, true, 'Queued MCP interjection must reach next planner turn');
  } finally {
    B.CliModelRunner.prototype.run = origCliRun;
    await mcpClient.close();
    await mcpServer.close();
  }
  console.log('[PASS] Mid-run Interject (budget exemption, Compare fanout, MCP app_controls)');

  // 7. Safety fuses: Max calls cap, repeatLimit circuit breaker, quotaFloor check
  const loopOut = await B.runOrchestration({
    task: 'infinite handback',
    config: singleGptGpt,
    repeatLimit: 2,
    runner: {
      async run(req) {
        if (req.stage === 'Relay plan') {
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['loop'], acceptanceCriteria: [], instructionForExecutor: 'try' }), durationMs: 1, resolvedModel: req.model };
        }
        return {
          text: 'draft\n<<<BIMO_HANDOFF>>>{"status":"HANDBACK","completed":[],"decisionNeeded":"same-blocker","summary":"stuck"}<<<END_BIMO_HANDOFF>>>',
          durationMs: 1,
          resolvedModel: req.model,
        };
      },
    },
  });
  assert.equal(loopOut.approved, false);
  assert.ok((loopOut.warnings ?? []).some((w) => w.includes('Circuit breaker')));

  // quotaFloor blocks run when remaining <= floor; quotaFloor=0 allows low quota
  store.saveQuotaCache({
    fetchedAt: Date.now(),
    gpt: { provider: 'gpt', status: 'ok', planType: 'plus', fiveHour: { usedPercent: 90, remainingPercent: 10, windowMins: 300, resetsAt: null }, weekly: { usedPercent: 20, remainingPercent: 80, windowMins: 10080, resetsAt: null } },
    gemini: { provider: 'gemini', status: 'ok', planType: 'Gemini Pro', fiveHour: { usedPercent: 10, remainingPercent: 90, windowMins: 300, resetsAt: null }, weekly: { usedPercent: 10, remainingPercent: 90, windowMins: 10080, resetsAt: null } },
  });
  const qStop = new B.Session(store, B.policy({ quotaFloor: 10 }), {
    async run(req) { return { text: 'ok', durationMs: 1, resolvedModel: req.model }; },
  }, 'q-stop');
  await assert.rejects(
    qStop.run({ provider: 'gpt', model: 'gpt-6.3-astra', effort: 'low', prompt: 'hi' }, singleGptGpt),
    /Quota low or unavailable/,
  );
  const qAllow = new B.Session(store, B.policy({ quotaFloor: 0 }), {
    async run(req) { return { text: 'ok', durationMs: 1, resolvedModel: req.model }; },
  }, 'q-allow');
  await qAllow.run({ provider: 'gpt', model: 'gpt-6.3-astra', effort: 'low', prompt: 'hi' }, singleGptGpt);
  qAllow.finish(true);
  console.log('[PASS] Circuit breakers (repeatLimit, Max calls, quotaFloor 0% vs 10%)');

  // 8. Legacy v1.5.0 config.json migration + malformed v2.0.0 fail-closed
  const legacyV15Config = {
    version: 1,
    active: true,
    orchestratorEnabled: true,
    normal: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'high' },
    decisionOrder: ['gpt', 'gemini'],
    decisionModels: {
      gpt: { enabled: true, model: 'gpt-6.3-astra', effort: 'medium' },
      gemini: { enabled: true, model: 'Gemini 4 Neon', effort: 'high' },
    },
    executionModels: {
      gpt: { enabled: false, model: 'gpt-6.2-sol', effort: 'high' },
      gemini: { enabled: true, model: 'Gemini 4 Hydrogen', effort: 'medium' },
    },
    decisionMode: 'collaborate',
    maxRounds: 3,
    executionStrategy: 'split',
  };
  const migrated = B.normalizeConfig(legacyV15Config);
  assert.equal(migrated.orchestratorTopology, 'dual');
  assert.equal(migrated.dualSelectionMode, 'auto');
  assert.equal(migrated.decisionMode, 'collaborate');
  assert.equal(migrated.dualOrchestrator.collaborate.executor.model, 'Gemini 4 Hydrogen');
  assert.equal(migrated.singleOrchestrator.planner.model, 'gpt-6.3-astra');
  assert.equal(migrated.singleOrchestrator.executor.model, 'gpt-6.2-sol');

  const cfgStoreDir = path.join(tmpRoot, 'cfg-malformed');
  const cfgStore = new B.ConfigStore(cfgStoreDir);
  cfgStore.ensureDir();
  fs.writeFileSync(path.join(cfgStoreDir, 'config.json'), '{bad-json', 'utf8');
  assert.equal(cfgStore.loadConfig().active, false, 'Malformed config must stay Off');
  console.log('[PASS] Legacy v1.5.0 config migration & malformed config fail-closed');

  // 9. P1-1..P1-5 + P2-1/P2-3 v2.0.2 Reliability hardening regressions
  // P1-1: 6,500-char deliverable with mid-document bug marker reaches Collaborate verifier intact; >32,500-char flags truncation & omits false factCheckPassed=true
  const makeSizedRunner = (docText) => {
    let verifierSawMidMarker = false;
    return {
      get verifierSawMidMarker() { return verifierSawMidMarker; },
      runner: {
        async run(req) {
          if (req.stage === 'Relay execute') {
            return { text: `${docText}\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["doc"],"summary":"ok"}<<<END_BIMO_HANDOFF>>>`, durationMs: 1, resolvedModel: req.model };
          }
          const isVerify = req.prompt.includes('last status=DONE') || req.prompt.includes('finished execution');
          if (isVerify && req.prompt.includes('MID_ERR_MARKER_42')) verifierSawMidMarker = true;
          if (req.stage === 'Joint plan') {
            return { text: JSON.stringify(isVerify ? { stance: 'ok', plan: [], gptSubtasks: [], finalAnswer: 'ACCEPT' } : { stance: 's', plan: ['p1'], gptSubtasks: ['x'] }), durationMs: 1, resolvedModel: req.model };
          }
          if (req.stage === 'Synthesize') {
            return { text: JSON.stringify(isVerify ? { stance: 'ok', plan: [], gptSubtasks: [], approved: true, finalAnswer: 'ACCEPT' } : { stance: 's', plan: ['p1'], gptSubtasks: ['x'] }), durationMs: 1, resolvedModel: req.model };
          }
          const pid = req.prompt.match(/（版本 (prop_[a-f0-9]+)）/)?.[1] ?? '';
          return { text: JSON.stringify({ proposalId: pid, agreed: true, edits: [], requiredChanges: [] }), durationMs: 1, resolvedModel: req.model };
        },
      },
    };
  };
  const midDoc6500 = `${'A'.repeat(3000)}\nMID_ERR_MARKER_42\n${'B'.repeat(3500)}`;
  const h6500 = makeSizedRunner(midDoc6500);
  const res6500 = await B.runOrchestration({ task: 'long doc check', config: collabCfg, runner: h6500.runner, quality: { finalOutputReview: true, unifiedEditor: false, factVerification: true } });
  assert.equal(h6500.verifierSawMidMarker, true, '6,500-char deliverable middle must reach Collaborate verifier untruncated');
  assert.equal(res6500.factCheckPassed, true);

  const hugeDoc33000 = `${'A'.repeat(16500)}\nMID_ERR_MARKER_42\n${'B'.repeat(16500)}`;
  const hHuge = makeSizedRunner(hugeDoc33000);
  const resHuge = await B.runOrchestration({ task: 'huge doc check', config: collabCfg, runner: hHuge.runner, quality: { finalOutputReview: true, unifiedEditor: false, factVerification: true } });
  assert.ok((resHuge.warnings ?? []).some((w) => w.includes('32,000 chars')), 'Must warn when deliverable exceeds 32,000-char review window');
  assert.equal(resHuge.factCheckPassed, undefined, 'Truncated review must not claim factCheckPassed=true');

  // P1-2: factVerification:false never reports factCheckPassed=true
  const supNoFact = await B.runOrchestration({
    task: 'sup no fact check',
    config: supCfg,
    quality: { factVerification: false, unifiedEditor: false },
    runner: {
      async run(req) {
        if (req.stage === 'Worker plan') {
          if (req.prompt.includes('status=DONE')) return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 1, resolvedModel: req.model };
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['w'], acceptanceCriteria: [], instructionForExecutor: 'w' }), durationMs: 1, resolvedModel: req.model };
        }
        if (req.stage === 'Worker execute') return { text: 'draft\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
        return { text: JSON.stringify({ verdict: 'PASS', issues: [], fixes: [] }), durationMs: 1, resolvedModel: req.model };
      },
    },
  });
  assert.equal(supNoFact.approved, true);
  assert.equal(supNoFact.factCheckPassed, undefined, 'factVerification:false must return undefined, never true');

  // P1-3: Empty {"action":"DONE"} with no finalAnswer & no executor deliverable must NOT be approved
  const emptyDoneOut = await B.runOrchestration({
    task: 'empty done',
    config: singleGptGpt,
    repeatLimit: 2,
    runner: {
      async run() {
        return { text: '{"action":"DONE"}', durationMs: 1, resolvedModel: 'gpt-6.3-astra' };
      },
    },
  });
  assert.equal(emptyDoneOut.approved, false);
  assert.notEqual(emptyDoneOut.deliverables[0].content, '{"action":"DONE"}');

  // P1-4: Interject arriving during planner DONE turn + Supervise Worker-turn & Gate-turn interjection sync
  let lateDoneCalls = 0;
  const lateQueue = [];
  const lateDoneRes = await B.runOrchestration({
    task: 'late interject on done',
    config: singleGptGpt,
    drainInterjections: () => lateQueue.splice(0, lateQueue.length),
    runner: {
      async run(req) {
        if (req.stage === 'Relay plan') {
          lateDoneCalls++;
          if (lateDoneCalls === 1) {
            return { text: JSON.stringify({ action: 'EXECUTE', plan: ['d'], acceptanceCriteria: [], instructionForExecutor: 'd' }), durationMs: 1, resolvedModel: req.model };
          }
          if (lateDoneCalls === 2) {
            lateQueue.push('LATE_NOTE_BEFORE_EXIT'); // arrives while planner is returning DONE!
            return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 1, resolvedModel: req.model };
          }
          assert.ok(req.prompt.includes('LATE_NOTE_BEFORE_EXIT'), 'Planner must re-open after late interjection before DONE');
          return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '', finalAnswer: 'Applied late note cleanly' }), durationMs: 1, resolvedModel: req.model };
        }
        return { text: 'exec-draft\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
      },
    },
  });
  assert.equal(lateDoneCalls, 3);
  assert.equal(lateDoneRes.deliverables[0].content, 'Applied late note cleanly');

  const supSyncQueue = [];
  let gateSawWorkerNote = false;
  let supWorkerIter = 0;
  const supSyncRes = await B.runOrchestration({
    task: 'supervise note sync',
    config: supCfg,
    drainInterjections: () => supSyncQueue.splice(0, supSyncQueue.length),
    runner: {
      async run(req) {
        if (req.stage === 'Worker plan') {
          if (supWorkerIter === 0) supSyncQueue.push('SUP_WORKER_NOTE');
          supWorkerIter++;
          if (req.prompt.includes('status=DONE') && !req.prompt.includes('Apply mid-run user instruction')) {
            return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 1, resolvedModel: req.model };
          }
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['w'], acceptanceCriteria: [], instructionForExecutor: req.prompt.includes('GATE_LATE_NOTE') ? 'apply gate note' : 'w' }), durationMs: 1, resolvedModel: req.model };
        }
        if (req.stage === 'Worker execute') {
          return {
            text: `${req.prompt.includes('apply gate note') ? 'final-with-gate-note' : 'first-draft'}\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"ok"}<<<END_BIMO_HANDOFF>>>`,
            durationMs: 1,
            resolvedModel: req.model,
          };
        }
        // Supervise gate
        if (req.prompt.includes('SUP_WORKER_NOTE')) gateSawWorkerNote = true;
        if (!req.prompt.includes('final-with-gate-note')) {
          supSyncQueue.push('GATE_LATE_NOTE'); // arrives during supervisor PASS review!
          return { text: JSON.stringify({ verdict: 'PASS', issues: [], fixes: [] }), durationMs: 1, resolvedModel: req.model };
        }
        return { text: JSON.stringify({ verdict: 'PASS', issues: [], fixes: [] }), durationMs: 1, resolvedModel: req.model };
      },
    },
  });
  assert.equal(gateSawWorkerNote, true, 'Supervise gate must see interjections queued during Worker turns');
  assert.equal(supSyncRes.deliverables[0].content, 'final-with-gate-note', 'Gate late interjection must defer PASS until reworked');

  // P2-1 & P2-3: Collaborate skips post-exec verification when finalOutputReview:false (6 calls min)
  let verifyPhaseEntered = false;
  const noFinalReviewRes = await B.runOrchestration({
    task: 'skip final review',
    config: collabCfg,
    quality: { finalOutputReview: false, unifiedEditor: false, factVerification: false },
    runner: {
      async run(req) {
        if (req.stage === 'Relay execute') {
          return { text: 'c-direct-deliverable\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
        }
        if (req.prompt.includes('last status=DONE') || req.prompt.includes('finished execution')) verifyPhaseEntered = true;
        if (req.stage === 'Joint plan' || req.stage === 'Synthesize') {
          return { text: JSON.stringify({ stance: 's', plan: ['p'], gptSubtasks: ['x'] }), durationMs: 1, resolvedModel: req.model };
        }
        const pid = req.prompt.match(/（版本 (prop_[a-f0-9]+)）/)?.[1] ?? '';
        return { text: JSON.stringify({ proposalId: pid, agreed: true, edits: [], requiredChanges: [] }), durationMs: 1, resolvedModel: req.model };
      },
    },
  });
  assert.equal(verifyPhaseEntered, false, 'finalOutputReview:false must skip post-exec verification round');
  assert.equal(noFinalReviewRes.approved, true);
  assert.equal(noFinalReviewRes.deliverables[0].content, 'c-direct-deliverable');
  assert.equal(noFinalReviewRes.factCheckPassed, undefined);
  console.log('[PASS] v2.0.2 reliability regressions (32k review window, honest factCheck, non-empty DONE, interject sync, finalReview toggle)');

  // 10. v2.0.3 Final Reliability Patch regressions
  // 10a: Collaborate empty DONE deliverable rejected (both with finalOutputReview:true returning ACCEPT & false)
  const makeEmptyCRunner = () => ({
    async run(req) {
      if (req.stage === 'Relay execute') {
        return { text: '<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"done"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
      }
      if (req.stage === 'Joint plan' || req.stage === 'Synthesize') {
        return { text: JSON.stringify({ stance: 'plan', plan: ['step1'], gptSubtasks: ['exec'], approved: true, finalAnswer: 'ACCEPT' }), durationMs: 1, resolvedModel: req.model };
      }
      const pid = req.prompt.match(/（版本 (prop_[a-f0-9]+)）/)?.[1] ?? '';
      return { text: JSON.stringify({ proposalId: pid, agreed: true, edits: [], requiredChanges: [] }), durationMs: 1, resolvedModel: req.model };
    },
  });
  const collabEmptyFinalOn = await B.runOrchestration({
    task: 'empty collab exec with review',
    config: collabCfg,
    repeatLimit: 2,
    quality: { finalOutputReview: true, unifiedEditor: false },
    runner: makeEmptyCRunner(),
  });
  assert.equal(collabEmptyFinalOn.approved, false, 'Empty C DONE must not approve or output ACCEPT');
  assert.notEqual(collabEmptyFinalOn.deliverables[0].content.trim(), 'ACCEPT');

  const collabEmptyFinalOff = await B.runOrchestration({
    task: 'empty collab exec no review',
    config: collabCfg,
    repeatLimit: 2,
    quality: { finalOutputReview: false, unifiedEditor: false },
    runner: makeEmptyCRunner(),
  });
  assert.equal(collabEmptyFinalOff.approved, false, 'Empty C DONE with finalOutputReview:false must not approve raw plan');
  assert.ok(collabEmptyFinalOff.deliverables[0].content.includes('未产生有效交付件'));

  // 10b: Single & Compare >32,000-char deliverable emit planner review truncation warnings
  let single33kTurn = 0;
  const single33k = await B.runOrchestration({
    task: 'single > 32k truncation warning',
    config: singleGptGpt,
    runner: {
      async run(req) {
        if (req.stage === 'Relay plan') {
          single33kTurn++;
          if (single33kTurn === 1) return { text: JSON.stringify({ action: 'EXECUTE', plan: ['go'], instructionForExecutor: 'go' }), durationMs: 1, resolvedModel: req.model };
          return { text: JSON.stringify({ action: 'DONE', finalAnswer: '' }), durationMs: 1, resolvedModel: req.model };
        }
        return { text: `${'X'.repeat(32500)}\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"big"}<<<END_BIMO_HANDOFF>>>`, durationMs: 1, resolvedModel: req.model };
      },
    },
  });
  assert.ok((single33k.warnings ?? []).some((w) => w.includes('32,000 chars') && w.includes('Relay')), 'Single >32k deliverable must warn');

  const cmp33k = await B.runOrchestration({
    task: 'compare > 32k truncation warning',
    config: { ...compareCfg, permissions: singleGptGpt.permissions },
    runner: {
      async run(req) {
        if (req.stage.endsWith('plan')) {
          if (req.prompt.includes('status=DONE')) return { text: JSON.stringify({ action: 'DONE' }), durationMs: 1, resolvedModel: req.model };
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['go'], instructionForExecutor: 'go' }), durationMs: 1, resolvedModel: req.model };
        }
        return { text: `${'Y'.repeat(32500)}\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"big"}<<<END_BIMO_HANDOFF>>>`, durationMs: 1, resolvedModel: req.model };
      },
    },
  });
  assert.ok((cmp33k.warnings ?? []).some((w) => w.includes('32,000 chars')), 'Compare >32k deliverable must warn');

  // 10c: Late interjection during finalization emits transparent warning without inflating interjectionsApplied; Compare asymmetric note warns
  const unappliedQueue = [];
  const lateUnifyRes = await B.runOrchestration({
    task: 'late note during finalize',
    config: {
      ...supCfg,
      dualOrchestrator: {
        ...supCfg.dualOrchestrator,
        supervise: {
          supervisor: { provider: 'gpt', model: 'gpt-6.3-astra', effort: 'high' },
          planner: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'high' },
          executor: { provider: 'gpt', model: 'gpt-6.1-terra', effort: 'medium' },
        },
      },
    },
    drainInterjections: () => unappliedQueue.splice(0, unappliedQueue.length),
    quality: { unifiedEditor: true, factVerification: false },
    runner: {
      async run(req) {
        if (req.stage === 'Worker plan') {
          if (req.prompt.includes('status=DONE')) return { text: JSON.stringify({ action: 'DONE' }), durationMs: 1, resolvedModel: req.model };
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['w'], instructionForExecutor: 'w' }), durationMs: 1, resolvedModel: req.model };
        }
        if (req.stage === 'Worker execute') return { text: 'draft-ok\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
        if (req.stage === 'Supervise gate') return { text: JSON.stringify({ verdict: 'PASS', issues: [], fixes: [] }), durationMs: 1, resolvedModel: req.model };
        if (req.stage === 'Unify output') {
          unappliedQueue.push('TOO_LATE_FINAL_EDIT_NOTE');
          return { text: 'polished-ok', durationMs: 1, resolvedModel: req.model };
        }
        throw new Error(`Unexpected stage ${req.stage}`);
      },
    },
  });
  assert.equal(lateUnifyRes.approved, true);
  assert.equal(lateUnifyRes.interjectionsApplied, undefined);
  assert.ok((lateUnifyRes.warnings ?? []).some((w) => w.includes('late interjection(s) arrived during finalization') && w.includes('TOO_LATE_FINAL_EDIT_NOTE')));

  const asymQueue = [];
  let branchAFastDone = false;
  const asymCmpRes = await B.runOrchestration({
    task: 'asymmetric compare interjection',
    config: { ...compareCfg, permissions: singleGptGpt.permissions },
    drainInterjections: () => asymQueue.splice(0, asymQueue.length),
    runner: {
      async run(req) {
        if (req.stage === 'Branch A plan') {
          if (req.prompt.includes('status=DONE')) {
            branchAFastDone = true;
            return { text: JSON.stringify({ action: 'DONE' }), durationMs: 1, resolvedModel: req.model };
          }
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['a'], instructionForExecutor: 'a' }), durationMs: 1, resolvedModel: req.model };
        }
        if (req.stage === 'Branch B execute') {
          await new Promise((r) => setTimeout(r, 25));
          if (branchAFastDone) asymQueue.push('LATE_BRANCH_B_ONLY');
          return { text: 'b-done\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"b"}<<<END_BIMO_HANDOFF>>>', durationMs: 25, resolvedModel: req.model };
        }
        if (req.stage === 'Branch B plan' && req.prompt.includes('status=DONE')) {
          return { text: JSON.stringify({ action: 'DONE' }), durationMs: 1, resolvedModel: req.model };
        }
        if (req.stage === 'Branch B plan') {
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['b'], instructionForExecutor: 'b' }), durationMs: 1, resolvedModel: req.model };
        }
        return { text: 'a-done\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"a"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
      },
    },
  });
  assert.ok((asymCmpRes.warnings ?? []).some((w) => w.includes('only applied to the still-running branch')));

  // 10d: MCP Dual Auto preflight uses selectDualModeFromPrompt before planRun (calls=4 allows Supervise audit, blocks Collaborate design)
  const autoPreflightStore = new B.ConfigStore(path.join(tmpRoot, 'auto-preflight'));
  autoPreflightStore.saveConfig(autoCfg);
  const autoSrv = B.createBiMoServer(autoPreflightStore);
  const [acT, asT] = InMemoryTransport.createLinkedPair();
  await autoSrv.connect(asT);
  const autoCli = new Client({ name: 'auto-preflight-test', version: '2.0.3' });
  await autoCli.connect(acT);
  const origCliRun2 = B.CliModelRunner.prototype.run;
  B.CliModelRunner.prototype.run = async function (req) {
    if (req.stage === 'Worker plan') {
      if (req.prompt.includes('status=DONE')) return { text: JSON.stringify({ action: 'DONE' }), durationMs: 1, resolvedModel: req.model };
      return { text: JSON.stringify({ action: 'EXECUTE', plan: ['audit'], instructionForExecutor: 'audit' }), durationMs: 1, resolvedModel: req.model };
    }
    if (req.stage === 'Worker execute') return { text: 'audited-ok\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":[],"summary":"ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
    return { text: JSON.stringify({ verdict: 'PASS', issues: [], fixes: [] }), durationMs: 1, resolvedModel: req.model };
  };
  try {
    const st0 = (await autoCli.callTool({ name: 'app_controls', arguments: { action: 'status' } })).structuredContent;
    await autoCli.callTool({
      name: 'app_controls',
      arguments: { action: 'save', key: st0.key, limits: { calls: 4, unifiedEditor: false, autoRoute: 'off' } },
    });
    const supAllowed = await autoCli.callTool({
      name: 'run_orchestration',
      arguments: { task: 'Review and audit auth token refresh logic' },
    });
    assert.equal(supAllowed.isError, undefined, 'Dual Auto Supervise (min 4) must run under Max calls=4');
    assert.equal(supAllowed.structuredContent.latestResult.selectedDualMode.mode, 'supervise');
    assert.equal(supAllowed.structuredContent.latestResult.selectedDualMode.source, 'prompt_auto');

    const collabBlocked = await autoCli.callTool({
      name: 'run_orchestration',
      arguments: { task: 'Design a general event-driven architecture plan' },
    });
    assert.equal(collabBlocked.isError, true, 'Dual Auto Collaborate (min 11) must be preflight-blocked under Max calls=4');
  } finally {
    B.CliModelRunner.prototype.run = origCliRun2;
    await autoCli.close();
    await autoSrv.close();
  }
  console.log('[PASS] v2.0.3 final reliability regressions (empty Collaborate DONE, 32k Single/Compare warn, late interject warn, Dual Auto preflight)');

  // 11. v2.0.4 Active auto-routing directive & BIMO_SUBCALL recursion shield
  const routeStore = new B.ConfigStore(path.join(tmpRoot, 'active-routing'));
  routeStore.saveConfig(B.normalizeConfig({
    active: true,
    orchestratorEnabled: false,
    normal: { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'low' },
  }));
  const routeSrv = B.createBiMoServer(routeStore);
  const [rcT, rsT] = InMemoryTransport.createLinkedPair();
  await routeSrv.connect(rsT);
  const routeCli = new Client({ name: 'active-route-test', version: '2.0.4' });
  await routeCli.connect(rcT);
  const prevSubcall = process.env.BIMO_SUBCALL;
  try {
    const activeInfo = await routeCli.callTool({ name: 'get_active_config', arguments: {} });
    assert.equal(activeInfo.structuredContent.active, true);
    assert.equal(activeInfo.structuredContent.mustDelegate, true);
    assert.ok(activeInfo.content[0].text.includes('MANDATORY'), 'Active get_active_config must instruct mandatory delegation');

    routeStore.saveConfig(B.normalizeConfig({ active: false, orchestratorEnabled: false }));
    const offInfo = await routeCli.callTool({ name: 'get_active_config', arguments: {} });
    assert.equal(offInfo.structuredContent.active, false);
    assert.equal(offInfo.structuredContent.mustDelegate, false);

    routeStore.saveConfig(B.normalizeConfig({ active: true, orchestratorEnabled: false }));
    process.env.BIMO_SUBCALL = '1';
    const subCfg = await routeCli.callTool({ name: 'get_active_config', arguments: {} });
    assert.equal(subCfg.structuredContent.mustDelegate, false);
    assert.equal(subCfg.structuredContent.subcallGuard, true);

    const subRun = await routeCli.callTool({ name: 'run_orchestration', arguments: { task: 'recurse' } });
    assert.equal(subRun.isError, true, 'BIMO_SUBCALL=1 must block recursive run_orchestration');
    const subSingle = await routeCli.callTool({
      name: 'invoke_single_model',
      arguments: { provider: 'gpt', model: 'gpt-6.3-astra', prompt: 'recurse' },
    });
    assert.equal(subSingle.isError, true, 'BIMO_SUBCALL=1 must block recursive invoke_single_model');
  } finally {
    if (prevSubcall === undefined) delete process.env.BIMO_SUBCALL;
    else process.env.BIMO_SUBCALL = prevSubcall;
    await routeCli.close();
    await routeSrv.close();
  }
  console.log('[PASS] v2.0.4 active auto-routing directive & BIMO_SUBCALL recursion shield');

  // 12. v2.0.5 workspace-free auto-sandbox read-only fallback, multi-root guard, and MCP tool annotations
  const wsFreeDir = path.join(tmpRoot, 'ws-free');
  fs.mkdirSync(wsFreeDir, { recursive: true });
  const wsStore = new B.ConfigStore(wsFreeDir);
  const wsAutoCfg = B.normalizeConfig({
    active: true,
    orchestratorEnabled: false,
    normal: { provider: 'gpt', model: 'GPT-6.3 Astra', effort: 'low' },
    permissions: { preset: 'auto-sandbox', workingDir: '' },
  });
  let seenSandbox = null;
  let seenGeminiMode = null;
  const captureRunner = {
    run: async (req, cfg) => {
      seenSandbox = cfg.permissions.gptSandbox;
      seenGeminiMode = cfg.permissions.geminiMode;
      return { ok: true, output: '39', durationMs: 5 };
    },
  };
  const noWsSession = new B.Session(wsStore, B.policy(), captureRunner, 'ws-free');
  try {
    const gptOut = await noWsSession.run(
      { provider: 'gpt', model: 'GPT-6.3 Astra', effort: 'low', prompt: '16+23' },
      wsAutoCfg,
    );
    assert.equal(gptOut.ok, true);
    assert.equal(seenSandbox, 'read-only', 'Workspace-free auto-sandbox must clamp GPT to read-only');
    const gemOut = await noWsSession.run(
      { provider: 'gemini', model: 'Gemini 4 Neon', effort: 'low', prompt: '16+23' },
      wsAutoCfg,
    );
    assert.equal(gemOut.ok, true);
    assert.equal(seenGeminiMode, 'plan-sandbox', 'Workspace-free auto-sandbox must clamp Gemini to plan-sandbox');
  } finally {
    clearTimeout(noWsSession.timer);
  }

  const multiRootSession = new B.Session(
    wsStore,
    B.policy(),
    captureRunner,
    'multi',
    undefined,
    'C:\\RepoA|C:\\RepoB',
  );
  try {
    await assert.rejects(
      () => multiRootSession.run({ provider: 'gpt', model: 'GPT-6.3 Astra', effort: 'low', prompt: 'edit' }, wsAutoCfg),
      /Select a single Git working directory first/,
    );
  } finally {
    clearTimeout(multiRootSession.timer);
  }

  const [annSrvTr, annCliTr] = InMemoryTransport.createLinkedPair();
  const annSrv = B.createBiMoServer(wsStore);
  const annCli = new Client({ name: 'ann-check', version: '2.0.5' });
  await Promise.all([annSrv.connect(annSrvTr), annCli.connect(annCliTr)]);
  try {
    const listed = await annCli.listTools();
    const byName = new Map(listed.tools.map((t) => [t.name, t]));
    for (const roName of ['open_panel', 'get_active_config', 'app_get_state', 'app_refresh_quotas', 'app_check_env', 'app_get_history']) {
      assert.equal(byName.get(roName)?.annotations?.readOnlyHint, true, `${roName} must advertise readOnlyHint=true`);
    }
    for (const execName of ['run_orchestration', 'invoke_single_model']) {
      assert.equal(byName.get(execName)?.annotations?.readOnlyHint, false, `${execName} must advertise readOnlyHint=false`);
    }
  } finally {
    await annCli.close();
    await annSrv.close();
  }
  console.log('[PASS] v2.0.5 workspace-free fallback, multi-root guard, and MCP tool annotations');
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
