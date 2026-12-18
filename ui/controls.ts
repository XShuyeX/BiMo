import type { Activity, Policy } from '../src/controls.js';
import type { QualityMetricsSummary } from '../src/quality.js';

type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>;
type Info = {
  key: string; limits: Policy; profiles: string[]; estimate: number; budgetWarning?: string; report?: string;
  approval?: {token:string;plan:string;source:string};
  patch?: {base:string;diff:string;digest:string;canApply:boolean;canUndo:boolean};
  session?: {id: string; running: boolean; events: Activity[]; status: string; budget: number; hasReport: boolean};
  qualityMetrics?: QualityMetricsSummary;
};

export function createControls(call: Call, refresh: () => Promise<void>) {
  const box = document.createElement('section');
  box.className = 'run-controls';
  box.innerHTML = `
    <div class="run-head">
      <button type="button" data-control="expand" aria-expanded="false">Run controls <span>+</span></button>
      <span role="status" id="run-state">Ready</span>
      <button type="button" data-control="stop" hidden>Stop</button>
    </div>
    <div id="interject-bar" class="interject-bar" hidden>
      <input id="interject-input" maxlength="1200" placeholder="Steer active run (routed to planner)...">
      <button type="button" data-control="interject">Interject</button>
    </div>
    <div id="run-body" hidden>
      <progress max="1" value="0" aria-label="Call budget used"></progress>
      <div id="run-events"></div>
      <div id="review-area"></div>
      <div class="run-actions">
        <button data-control="report" disabled>Export Markdown</button>
        <button data-control="status">Refresh</button>
      </div>
      <fieldset><legend>Workspace limits</legend>
        <div class="limits-grid">
          <label>Max calls<input type="number" min="1" max="100" id="calls" required></label>
          <label>Minutes<input type="number" min="1" max="120" id="minutes" required></label>
          <label>Quota floor %<input type="number" min="0" max="99" id="quotaFloor" required></label>
          <label>Repeated reviews<input type="number" min="0" max="10" id="repeatLimit" required></label>
          <label>Keep history (days)<input type="number" min="0" max="365" id="retention" required></label>
        </div>
        <div class="quota-chips">
          <span>Quota limit:</span>
          <button type="button" data-quota-floor="0">Unlimited (0%)</button>
          <button type="button" data-quota-floor="10">10%</button>
          <button type="button" data-quota-floor="20">20%</button>
          <button type="button" data-quota-floor="30">30%</button>
        </div>
        <small>Zero days keeps the last 50 runs. A shorter retention deletes older entries on save or access. Windows protects new history for your account.</small>
        <button data-control="encrypt">Encrypt existing workspace history</button>
        <small>Set a floor to stop when quota is low or unavailable. Zero disables the floor or repeat check.</small>
        <label>Quality &amp; review criteria<textarea id="rubric" rows="2" maxlength="1200" placeholder="Shared acceptance criteria sent to creators and reviewers"></textarea></label>
      </fieldset>
      <fieldset><legend>Output quality &amp; complementarity</legend>
        <div class="limits-grid">
          <label>Output style<select id="conciseness">
            <option value="concise">Concise</option>
            <option value="balanced">Balanced</option>
            <option value="detailed">Detailed</option>
          </select></label>
          <label>Review gate<select id="severityGate">
            <option value="blockers_only">Blockers only</option>
            <option value="major_and_blockers">Major &amp; blockers</option>
            <option value="strict">Strict</option>
          </select></label>
          <label>Auto-route<select id="autoRoute">
            <option value="off">Off</option>
            <option value="smart">Smart</option>
          </select></label>
        </div>
        <div class="quality-checks">
          <label class="q-check"><input type="checkbox" id="rolePromptsEnabled"><span>Role prompts</span></label>
          <label class="q-check"><input type="checkbox" id="finalOutputReview"><span>Final output review</span></label>
          <label class="q-check"><input type="checkbox" id="unifiedEditor"><span>Unified editor</span></label>
          <label class="q-check"><input type="checkbox" id="factVerification"><span>Fact verification</span></label>
          <label class="q-check"><input type="checkbox" id="protectCreativity"><span>Protect creativity</span></label>
        </div>
        <details class="role-details">
          <summary>Custom role prompts (optional)</summary>
          <label>GPT role prompt<textarea id="gptRolePrompt" rows="2" maxlength="600" placeholder="Leave blank for built-in precision &amp; anti-conservatism guidance"></textarea></label>
          <label>Gemini role prompt<textarea id="geminiRolePrompt" rows="2" maxlength="600" placeholder="Leave blank for built-in clarity &amp; anti-exaggeration guidance"></textarea></label>
        </details>
        <div class="run-actions"><button data-control="save">Save limits</button><button data-control="balanced">Load Balanced preset</button><span id="run-estimate"></span></div>
        <label>Routing presets for this workspace</label>
        <div class="run-actions"><input id="profile-name" placeholder="New preset" maxlength="48"><button data-control="preset">Save preset</button></div>
        <div class="run-actions"><select id="profiles" aria-label="Saved presets"></select><button data-control="load">Load</button><button data-control="delete">Delete</button></div>
        <small>Balanced enables Dual Auto-routing + Supervise (#1 GPT Astra -&gt; #2 Gemini Neon -&gt; Hydrogen) and anti-exaggeration criteria while keeping permissions &amp; history unchanged.</small>
      </fieldset>
      <div id="quality-stats">
        <div class="q-stats-head">
          <strong>Quality stats</strong>
          <button data-control="reset_metrics">Reset stats</button>
        </div>
        <div id="q-stats-body" class="q-stats-grid"></div>
        <small id="q-stats-rec"></small>
      </div>
    </div>
    <div id="budget-warning" role="alert"></div>
    <div id="run-message" role="alert"></div>`;
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) => box.querySelector<T>(selector)!;
  const body = $('#run-body');
  const msg = $('#run-message');
  const numeric = ['calls','minutes','quotaFloor','repeatLimit','retention'] as const;
  const checks = ['rolePromptsEnabled','finalOutputReview','unifiedEditor','factVerification','protectCreativity'] as const;
  const selects = ['conciseness','severityGate','autoRoute'] as const;
  const textareas = ['rubric','gptRolePrompt','geminiRolePrompt'] as const;
  const presets = $<HTMLSelectElement>('#profiles');
  let info: Info | undefined;
  let revision = 0;
  let busy = false;

  let shown = '';
  function showReview(data: Info) {
    const area = $('#review-area');
    const {approval,patch} = data;
    const key = [data.session?.id,approval?.token,patch?.digest,patch?.canApply,patch?.canUndo].join('/');
    if (key === shown) return;
    shown = key;
    area.replaceChildren();
    if (!approval && !patch) return;
    body.hidden = false;
    $('[data-control=expand]').setAttribute('aria-expanded','true');
    $('button span').textContent = '−';
    function line(tag:string, text:string, action?:string) {
      const node = document.createElement(tag);
      node.textContent = text;
      if (action) node.dataset.control = action;
      area.append(node);
    }
    if (approval) {
      line('strong','Approve this run in a temporary copy?');
      line('small',approval.source);
      line('pre',approval.plan);
      line('small','Includes all execution and rework calls in this run. Only apply a reviewed diff to your project.');
      line('button','Approve preview','approve');
      line('button','Decline','stop');
    } else if (patch) {
      line('strong','Git snapshot ' + patch.base.slice(0,10));
      line('pre',patch.diff || 'No tracked changes.');
      if (patch.canApply) line('button','Apply reviewed changes','apply');
      if (patch.canUndo) line('button','Undo before next run','undo');
      if (!patch.canApply && !patch.canUndo && patch.diff) line('small','Read-only diff. Application disabled.');
      line('button',patch.canUndo ? 'Forget undo' : 'Discard preview','discard');
    }
  }

  function paint(data: Info, reload: boolean) {
    showReview(data);
    $('#budget-warning').textContent = data.budgetWarning ?? '';
    const job = data.session;
    const events = job?.events ?? [];
    const budget = job?.budget ?? data.limits.calls;
    $('#run-state').textContent = job ? job.status + ' / ' + events.length + ' of ' + budget + ' calls' :
      'Up to ' + data.estimate + ' calls / limit ' + budget;
    $('[data-control=stop]').hidden = !job?.running;
    $('#interject-bar').hidden = !job?.running;
    const progress = $<HTMLProgressElement>('progress');
    progress.max = budget;
    progress.value = events.length;
    const log = $('#run-events');
    log.replaceChildren();
    for (const e of events.slice(-8).reverse()) {
      const row = document.createElement('div');
      const elapsed = ((e.elapsed ?? (Date.now() - e.started)) / 1000).toFixed(1);
      for (const item of [e.stage, e.model, e.status, elapsed + 's']) {
        const text = document.createElement('span');
        text.textContent = item;
        row.append(text);
      }
      log.append(row);
    }
    $<HTMLButtonElement>('[data-control=report]').disabled = !job?.hasReport;
    for (const fs of box.querySelectorAll<HTMLFieldSetElement>('fieldset')) fs.disabled = !!job?.running;
    $('#run-estimate').textContent = 'Estimated maximum ' + data.estimate + ' calls';
    const qm = data.qualityMetrics;
    const statsBody = $('#q-stats-body');
    statsBody.replaceChildren();
    if (qm) {
      const rate = qm.firstPassRate === null ? '-' : `${qm.firstPassRate}%`;
      const items = [
        `Runs: ${qm.runs}`,
        `1st-pass: ${rate}`,
        `Reworks: ${qm.reworkCount}`,
        `Exagg. caught: ${qm.exaggerationsCaught}`,
        `Consistency: ${qm.consistencyPasses}/${qm.consistencyChecks}`,
        `Saved calls: ${qm.autoRouteSavedCalls}`,
      ];
      for (const label of items) {
        const chip = document.createElement('span');
        chip.textContent = label;
        statsBody.append(chip);
      }
      $('#q-stats-rec').textContent = qm.recommendation;
    } else {
      $('#q-stats-rec').textContent = '';
    }
    if (reload || data.key !== info?.key) {
      for (const key of numeric) $<HTMLInputElement>('#'+key).value = String(data.limits[key]);
      for (const key of checks) $<HTMLInputElement>('#'+key).checked = Boolean(data.limits[key]);
      for (const key of selects) $<HTMLSelectElement>('#'+key).value = String(data.limits[key]);
      for (const key of textareas) $<HTMLTextAreaElement>('#'+key).value = String(data.limits[key] ?? '');
      $<HTMLInputElement>('#profile-name').value = '';
      presets.replaceChildren(...data.profiles.map(p => new Option(p,p)));
      for (const a of ['load','delete']) $<HTMLButtonElement>('[data-control='+a+']').disabled = !data.profiles.length;
    }
    info = data;
  }

  async function request(action = 'status', reload = false) {
    if (busy && action === 'status') return;
    const seq = ++revision;
    busy = true;
    try {
      const args: Record<string, unknown> = { action, id: info?.session?.id, key: info?.key };
      if (action === 'approve') args.token = info?.approval?.token;
      if (action === 'apply' || action === 'undo') args.digest = info?.patch?.digest;
      if (action === 'interject') {
        const inp = $<HTMLInputElement>('#interject-input');
        const message = inp.value.trim();
        if (!message) throw new Error('Enter an instruction before interjecting.');
        args.message = message;
      }
      if (action === 'preset' || action === 'save') {
        args.action = 'save';
        if (action === 'preset') {
          args.name = $<HTMLInputElement>('#profile-name').value.trim();
          if (!args.name) throw new Error('Enter a preset name.');
        }
        const limits = {} as Record<string, unknown>;
        for (const key of textareas) limits[key] = $<HTMLTextAreaElement>('#'+key).value;
        for (const key of checks) limits[key] = $<HTMLInputElement>('#'+key).checked;
        for (const key of selects) limits[key] = $<HTMLSelectElement>('#'+key).value;
        for (const key of numeric) {
          const input = $<HTMLInputElement>('#'+key);
          if (!input.reportValidity()) return;
          limits[key] = input.valueAsNumber;
        }
        args.limits = limits as unknown as Policy;
      } else if (action === 'load' || action === 'delete') args.name = presets.value;
      const raw = await call('app_controls', args) as {_meta?: Partial<Info>; structuredContent?: Info; isError?: boolean; content?: {text:string}[]};
      if (seq !== revision) return;
      if (raw.isError) throw new Error(raw.content?.[0]?.text || 'Could not update controls.');
      const data = { ...(raw.structuredContent ?? raw as Info), ...raw._meta };
      if (!data.limits) return;
      if (action === 'report' && !data.report) throw new Error('Host did not return the private report.');
      if (action === 'report' && data.report) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([data.report], {type:'text/markdown;charset=utf-8'}));
        a.download = 'BiMo-' + data.session?.id + '.md';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      }
      delete data.report;
      paint(data, reload);
      if (action === 'interject') $<HTMLInputElement>('#interject-input').value = '';
      if (action === 'load' || action === 'balanced') await refresh();
      if (action !== 'status') msg.textContent = action === 'stop' ? 'Stopped' : 'Done';
    } catch (e) {
      msg.textContent = e instanceof Error ? e.message : String(e);
    } finally {
      if (seq === revision) busy = false;
    }
  }

  box.addEventListener('click', e => {
    const qBtn = (e.target as Element).closest<HTMLButtonElement>('[data-quota-floor]');
    if (qBtn) {
      $<HTMLInputElement>('#quotaFloor').value = qBtn.dataset.quotaFloor!;
      return;
    }
    const btn = (e.target as Element).closest<HTMLButtonElement>('[data-control]');
    if (!btn) return;
    const action = btn.dataset.control!;
    msg.textContent = '';
    if (action === 'expand') {
      body.hidden = !body.hidden;
      btn.setAttribute('aria-expanded', String(!body.hidden));
      $('button span').textContent = body.hidden ? '+' : '−';
      if (!body.hidden) void request();
    } else void request(action, true);
  });
  setInterval(() => {
    if (box.isConnected && !document.hidden && (!body.hidden || info?.session?.running)) void request();
  }, 1300);
  return { mount(root: HTMLElement) {
    root.querySelector('.footer-line')?.before(box);
    if (!info) void request();
  }, request, forget() {
    ++revision;
    busy = false;
    if (info) paint({...info, session:undefined, approval:undefined}, false);
    void request();
  } };
}
