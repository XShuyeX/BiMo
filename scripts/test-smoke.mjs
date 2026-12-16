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
      export * from ${JSON.stringify(path.join(ROOT, 'src', 'orchestrator.ts'))};
      export * from ${JSON.stringify(path.join(ROOT, 'src', 'quota.ts'))};
      export * from ${JSON.stringify(path.join(ROOT, 'src', 'runners.ts'))};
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
  normalizeConfig,
  getTopologyTag,
  runOrchestration,
  parseCodexRateLimitsPayload,
  parseAgyQuotaOutput,
  resolveAgyModelSlug,
  buildCodexExecArgs,
  buildAgyExecArgs,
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
await testMcpServerEndToEnd();
