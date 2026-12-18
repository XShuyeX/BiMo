import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { fetchLatestRelease } from '../bin/bimo.mjs';

const bundle = buildSync({
  stdin: {loader:'ts', resolveDir:process.cwd(),
    contents:['config-store','types','orchestrator','controls','server','runners']
      .map(name => 'export * from "./src/' + name + '.ts";').join('\n')},
  platform:'node', format:'cjs', bundle:true, write:false, packages:'external',
}).outputFiles[0].text;
const box = {exports:{}};
new Function('module','exports','require','__dirname',bundle)(
  box, box.exports, createRequire(import.meta.url), process.cwd());
const B = box.exports;

if (process.argv[2] === '--worker') {
  const store = new B.ConfigStore(process.argv[3]);
  process.send('ready');
  await store.appendRun({runId:process.argv[4], timestamp:Date.now()},'test');
  process.disconnect();
} else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'bimo-stability-'));
  const store = new B.ConfigStore(dir);
  try {
    await testUpdater();
    testConfig(store);
    if (process.platform === 'win32') await testContention(store);
    // Keep discovery and quota checks independent of the developer's login.
    for (const key of ['PATH','USERPROFILE','HOME','APPDATA','LOCALAPPDATA']) process.env[key] = dir;
    await testMcp(store);
    await testRounds(store);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}

async function testUpdater() {
  const throttled = async () => ({ok:false,status:403});
  const fallback = () => [{draft:true,tag_name:'v9.9.9'}, {published_at:'today',tag_name:'v1.4.1'}];
  const pinned = await fetchLatestRelease('v1.4.1', () => assert.fail(), () => assert.fail());
  assert.equal(pinned.assets[1].browser_download_url,
    'https://github.com/XShuyeX/BiMo/releases/download/v1.4.1/bimo-v1.4.1.zip');
  assert.deepEqual(await fetchLatestRelease(null, throttled, fallback), pinned);
  await assert.rejects(fetchLatestRelease(null, throttled, () => []), /--version/);
  await assert.rejects(fetchLatestRelease('../bad'), /--version/);
  console.log('[PASS] Pinned update without API, 403 recovery, no silent fallback to local files');
}

function testConfig(store) {
  for (const invalid of [null,[],{}, {active:'false'}, {active:true, permissions:{customOverride:'false'}},
    {active:true, decisionModels:{gpt:{enabled:0}}}, {active:true,permissions:{preset:'invalid'}}]) {
    const body = JSON.stringify(invalid);
    fs.writeFileSync(store.configPath,body);
    const config = store.loadConfig();
    assert.equal(config.active,false);
    assert.equal(config.permissions.preset,'read-only');
    assert.equal(fs.readFileSync(store.configPath,'utf8'), body);
  }
  assert.throws(()=>store.saveConfig({active:'true'}), /Invalid/);
  store.saveConfig({active:false});
  assert.ok(fs.readdirSync(store.dataDir).some(f=>f.startsWith('config.json.invalid-')));
  assert.equal(store.saveConfig({saveHistory:true}).active,false);
  assert.equal(B.parseReviewVerdict('{"verdict":"PASS","issues":[],"fixes":["redo"]}').verdict,'REVISE');
  console.log('[PASS] Malformed configuration stays off, recovery copy, inconsistent PASS rejected');
}

async function testContention(store) {
  const lock = store.getHistoryPath('test')+'.lock';
  fs.writeFileSync(lock, process.pid+':test');
  const waiting = [], complete = [];
  for (const id of ['alpha','beta','gamma']) {
    const child = spawn(process.execPath,[process.argv[1],'--worker',store.dataDir,id],
      {stdio:['ignore','inherit','inherit','ipc'],windowsHide:true});
    waiting.push(new Promise((resolve,reject)=>{
      child.once('message',resolve);
      child.once('error',reject);
      child.once('exit',()=>reject(new Error('Writer closed before ready')));
    }));
    complete.push(new Promise(resolve => child.once('exit',resolve)));
  }
  try {
    await Promise.all(waiting);
    await new Promise(resolve=>setTimeout(resolve,2100));
  } finally { fs.unlinkSync(lock); }
  assert.deepEqual(await Promise.all(complete),[0,0,0]);
  assert.deepEqual(store.loadRecentRuns(5,'test').map(r=>r.runId).sort(),['alpha','beta','gamma']);
  assert.doesNotMatch(fs.readFileSync(store.getHistoryPath('test'),'utf8'),/alpha|beta|gamma/);
  fs.writeFileSync(lock,'');
  fs.utimesSync(lock,0,0);
  assert.ok(await store.clearHistory('test'));
  assert.ok(!fs.existsSync(lock));
  console.log('[PASS] Three Windows writers after 2.1s contention, DPAPI readback, stale lock recovery');
}

async function testMcp(store) {
  store.saveConfig({active:true,saveHistory:true});
  const quota = {status:'ok',fiveHour:null,weekly:null};
  store.saveQuotaCache({gpt:quota,gemini:quota,fetchedAt:Date.now()});
  const original = B.CliModelRunner.prototype.run;
  let count = 0;
  B.CliModelRunner.prototype.run = async req => {
    count++;
    return {text:'fixture output',durationMs:1,resolvedModel:req.model};
  };
  const client = new Client({name:'isolated-test',version:'1'});
  const server = B.createBiMoServer(store);
  const [a,b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a),server.connect(b)]);
  const rpc = (name,args={}) => client.callTool({name,arguments:args});
  const status = async () => (await rpc('app_controls',{action:'status'})).structuredContent;
  try {
    const env = B.checkEnvironment();
    env.codex.version = 'changed';
    assert.notEqual(B.checkEnvironment().codex.version, 'changed');
    const previous = (await rpc('get_active_config')).structuredContent;
    assert.equal(previous.env.checkedAt,env.checkedAt);
    store.saveConfig({...store.loadConfig(),active:false});
    assert.equal((await rpc('get_active_config')).structuredContent.config.active,false);
    store.saveConfig({...store.loadConfig(),active:true});
    await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok((await rpc('app_check_env')).structuredContent.env.checkedAt > env.checkedAt);
    store.appendRun = async () => { throw new Error('private diagnostic'); };
    store.getHistoryCount = () => { throw new Error('private diagnostic'); };
    const result = await rpc('run_orchestration',{task:'test'});
    assert.ok(!result.isError);
    assert.match(result.content[0].text,/fixture output/);
    assert.match(result.content[0].text,/History not saved/);
    assert.doesNotMatch(JSON.stringify(result),/private diagnostic/);
    assert.ok((await rpc('open_panel')).structuredContent.historyWarning);
    delete store.appendRun;
    delete store.getHistoryCount;
    const {key,session} = await status();
    assert.equal(session.status,'Completed');
    const report = () => rpc('app_controls',{action:'report',key,id:session.id});
    assert.match((await report())._meta.report,/fixture output/);
    await rpc('app_clear_history',{scope:'legacy'});
    assert.ok((await status()).session.hasReport);
    await rpc('app_clear_history',{scope:'current'});
    assert.ok(!(await status()).session);
    assert.ok((await report()).isError);
    const workspace = new B.Workspace(store);
    fs.writeFileSync(workspace.file,'{"limits":{"calls":"bad"}}');
    assert.ok((await rpc('run_orchestration',{task:'test'})).isError);
    fs.unlinkSync(workspace.file);
    const cfg = B.normalizeConfig({
      orchestratorEnabled: true,
      orchestratorTopology: 'dual',
      dualSelectionMode: 'supervise',
    });
    store.saveConfig(cfg);
    await rpc('app_controls',{action:'save',key,limits:{calls:1}});
    assert.ok((await status()).blocked);
    assert.ok((await rpc('run_orchestration',{task:'test'})).isError);
    assert.equal(count,1);
    await rpc('app_controls',{action:'save',key,limits:{calls:24}});
    const run = B.Session.prototype.run;
    try {
      B.Session.prototype.run = async function(req,...rest) {
        if (req.stage === 'Worker plan') {
          if (req.prompt.includes('Current executor output:')) {
            return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 1, resolvedModel: req.model };
          }
          return { text: JSON.stringify({ action: 'EXECUTE', plan: ['step1'], acceptanceCriteria: [], instructionForExecutor: 'run' }), durationMs: 1, resolvedModel: req.model };
        }
        if (req.stage === 'Supervise gate') this.stop('Time limit reached');
        return run.call(this,req,...rest);
      };
      const response = await rpc('run_orchestration',{task:'test'});
      const partial = response.structuredContent.latestResult;
      assert.equal(partial.approved,false);
      assert.equal(partial.interrupted,'Time limit reached');
      assert.equal(partial.deliverables[0].content,'fixture output');
      assert.ok((await status()).session.hasReport);
    } finally { B.Session.prototype.run = run; }
    await rpc('app_clear_history',{scope:'all'});
    assert.ok(!(await status()).session);
    console.log('[PASS] MCP history failure isolation, report purge, preflight, interrupted draft recovery');
  } finally {
    B.CliModelRunner.prototype.run = original;
    await client.close();
    await server.close();
  }
}

async function testRounds(store) {
  const single = B.normalizeConfig({ orchestratorEnabled: true, orchestratorTopology: 'single' });
  const compare = B.normalizeConfig({ orchestratorEnabled: true, orchestratorTopology: 'dual', dualSelectionMode: 'compare' });
  const supervise = B.normalizeConfig({ orchestratorEnabled: true, orchestratorTopology: 'dual', dualSelectionMode: 'supervise' });
  const collaborate = B.normalizeConfig({ orchestratorEnabled: true, orchestratorTopology: 'dual', dualSelectionMode: 'collaborate' });
  assert.equal(B.estimate(single), 3);
  assert.equal(B.estimate(compare), 6);
  assert.equal(B.estimate(supervise), 4);
  assert.equal(B.estimate(collaborate), 11);
  assert.equal(B.estimate(collaborate, { finalOutputReview: false }), 6);
  assert.equal(B.planRun(single, 2).blocked, true);
  assert.equal(B.planRun(collaborate, 11).blocked, undefined);

  // Verify unbounded dynamic relay succeeds across 6+ cycles within Max calls=24
  let handbacks = 0;
  let calls = 0;
  const multiTurnRunner = {
    async run(req) {
      calls++;
      assert.ok(req.prompt.includes('brief-marker'));
      if (req.stage === 'Relay plan') {
        if (handbacks >= 3 && req.prompt.includes('status=DONE')) {
          return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 1, resolvedModel: req.model };
        }
        return { text: JSON.stringify({ action: 'EXECUTE', plan: [`turn-${handbacks + 1}`], acceptanceCriteria: [], instructionForExecutor: 'continue' }), durationMs: 1, resolvedModel: req.model };
      }
      if (req.stage === 'Relay execute') {
        if (handbacks < 3) {
          handbacks++;
          return {
            text: `draft-${handbacks}\n<<<BIMO_HANDOFF>>>{"status":"HANDBACK","completed":[],"decisionNeeded":"choice-${handbacks}","summary":"need decision"}<<<END_BIMO_HANDOFF>>>`,
            durationMs: 1,
            resolvedModel: req.model,
          };
        }
        return { text: 'final-multi-relay\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["all"],"summary":"ok"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
      }
      if (req.stage === 'Worker plan') {
        if (req.prompt.includes('Current executor output:') && !req.prompt.includes('Supervisor / reviewer feedback')) {
          return { text: JSON.stringify({ action: 'DONE', plan: [], acceptanceCriteria: [], instructionForExecutor: '' }), durationMs: 1, resolvedModel: req.model };
        }
        return { text: JSON.stringify({ action: 'EXECUTE', plan: ['p'], acceptanceCriteria: [], instructionForExecutor: 'go' }), durationMs: 1, resolvedModel: req.model };
      }
      if (req.stage === 'Worker execute') {
        return { text: 'sup-worker-draft\n<<<BIMO_HANDOFF>>>{"status":"DONE","completed":["p"],"summary":"done"}<<<END_BIMO_HANDOFF>>>', durationMs: 1, resolvedModel: req.model };
      }
      if (req.stage === 'Supervise gate') {
        return { text: JSON.stringify({ verdict: 'REVISE', issues: ['fix'], fixes: ['fix'] }), durationMs: 1, resolvedModel: req.model };
      }
      return { text: 'ok', durationMs: 1, resolvedModel: req.model };
    },
  };
  const multiSession = new B.Session(store, B.policy({ calls: 24 }), multiTurnRunner, 'test');
  const full = await B.runOrchestration({ config: single, runner: multiSession, contextBrief: 'brief-marker', task: 'fixture', repeatLimit: 0 });
  assert.ok(full.approved);
  assert.equal(full.deliverables[0].content, 'final-multi-relay');
  assert.equal(multiSession.events.length, 9);
  multiSession.finish(true);
  console.log('[PASS] Unbounded multi-turn dynamic relay completed within call budget');

  calls = 0;
  const runs = Number(process.env.BIMO_STRESS_RUNS || 1000);
  for (let i = 0; i < runs; i++) {
    const config = i % 2 ? single : supervise;
    handbacks = 3; // deterministic 3-call Single relay or 9-call Supervise (3 cycles x 3 calls with repeatLimit=3)
    const session = new B.Session(store, B.policy({ calls: 24 }), multiTurnRunner, 'test');
    const result = await B.runOrchestration({
      config,
      runner: session,
      contextBrief: 'brief-marker',
      task: 'fixture',
      repeatLimit: 3,
    });
    session.finish(result.approved);
    assert.equal(result.approved, !!(i % 2));
    assert.ok(session.events.every((e) => e.status === 'Done'));
    assert.ok(!session.running);
  }
  console.log('[PASS]', runs, 'simulated sessions,', calls, 'mock calls, repeatLimit breaker and context preservation');
}
