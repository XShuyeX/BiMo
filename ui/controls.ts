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
      <button type="button" data-control="report" class="rc-head-btn" hidden>Export</button>
      <button type="button" data-control="stop" class="rc-head-btn" hidden>Stop</button>
    </div>
    <div id="interject-bar" class="interject-bar" hidden>
      <input id="interject-input" maxlength="1200" placeholder="Steer active run (routed to planner)...">
      <button type="button" data-control="interject">Interject</button>
    </div>
    <div id="run-body" hidden>
      <div id="run-activity" hidden>
        <progress max="1" value="0" aria-label="Call budget used"></progress>
        <div id="run-events"></div>
      </div>
      <div id="review-area"></div>
      <fieldset class="rc-fields">
        <div class="rc-grid-4">
          <label title="Hard cap on model calls per run"><span>Max calls</span><input type="number" min="1" max="100" id="calls" required></label>
          <label title="Timeout per run in minutes"><span>Minutes</span><input type="number" min="1" max="120" id="minutes" required></label>
          <label title="Stop after N repeated identical blockers (0 disables)"><span>Repeat stop</span><input type="number" min="0" max="10" id="repeatLimit" required></label>
          <label title="Stop when either subscription's 5h or weekly remaining quota is at or below this floor"><span>Quota floor</span><select id="quotaFloor">
            <option value="0">Unlimited (0%)</option>
            <option value="10">10%</option>
            <option value="20">20%</option>
            <option value="30">30%</option>
            <option value="50">50%</option>
          </select></label>
        </div>
        <div class="rc-grid-3">
          <label title="Controls verbosity and structure of final responses"><span>Style</span><select id="conciseness">
            <option value="concise">Concise</option>
            <option value="balanced">Balanced</option>
            <option value="detailed">Detailed</option>
          </select></label>
          <label title="Determines which issue severities require rework"><span>Review</span><select id="severityGate">
            <option value="blockers_only">Blockers only</option>
            <option value="major_and_blockers">Major &amp; blockers</option>
            <option value="strict">Strict</option>
          </select></label>
          <label title="Use 1 direct call for trivial questions"><span>Fast Q&amp;A</span><select id="autoRoute">
            <option value="off">Off</option>
            <option value="smart">Smart</option>
          </select></label>
        </div>
        <details class="adv-details">
          <summary>Advanced</summary>
          <div class="adv-body">
            <label><span>Quality &amp; review criteria</span><textarea id="rubric" rows="2" maxlength="1200" placeholder="Shared criteria for creators and reviewers"></textarea></label>
            <div class="quality-checks">
              <label class="q-check"><input type="checkbox" id="rolePromptsEnabled"><span>Role prompts</span></label>
              <label class="q-check"><input type="checkbox" id="finalOutputReview"><span>Final review</span></label>
              <label class="q-check"><input type="checkbox" id="unifiedEditor"><span>Unified editor</span></label>
              <label class="q-check"><input type="checkbox" id="factVerification"><span>Fact check</span></label>
              <label class="q-check"><input type="checkbox" id="protectCreativity"><span>Protect creativity</span></label>
            </div>
            <label><span>GPT role prompt</span><textarea id="gptRolePrompt" rows="2" maxlength="600" placeholder="Leave blank for built-in precision &amp; anti-conservatism guidance"></textarea></label>
            <label><span>Gemini role prompt</span><textarea id="geminiRolePrompt" rows="2" maxlength="600" placeholder="Leave blank for built-in clarity &amp; anti-exaggeration guidance"></textarea></label>
            <div class="rc-inline-row">
              <button type="button" data-control="balanced" title="Apply GPT Supervise + Gemini Neon/Hydrogen preset">Load Balanced</button>
              <input id="profile-name" placeholder="New preset" maxlength="48">
              <button type="button" data-control="preset">Save</button>
            </div>
            <div class="rc-inline-row">
              <select id="profiles" aria-label="Saved presets"></select>
              <button type="button" data-control="load">Load</button>
              <button type="button" data-control="delete">Delete</button>
            </div>
            <div class="rc-inline-row rc-history-row">
              <label title="Days to retain encrypted workspace run history (0 keeps latest 50)"><span>Keep history (days)</span><input type="number" min="0" max="365" id="retention" required></label>
              <button type="button" data-control="encrypt" title="Seal legacy plaintext workspace history with Windows DPAPI">Encrypt legacy</button>
            </div>
            <div id="quality-stats" class="rc-stats-line">
              <span id="q-stats-body">Runs: 0</span>
              <button type="button" data-control="reset_metrics">Reset</button>
            </div>
          </div>
        </details>
      </fieldset>
    </div>
    <div id="budget-warning" role="alert"></div>
    <div id="run-message" role="alert"></div>`;

  const $ = <T extends HTMLElement = HTMLElement>(selector: string) => box.querySelector<T>(selector)!;
  const body = $('#run-body');
  const msg = $('#run-message');
  const fields = $<HTMLFieldSetElement>('.rc-fields');
  const numeric = ['calls', 'minutes', 'repeatLimit', 'retention'] as const;
  const checks = ['rolePromptsEnabled', 'finalOutputReview', 'unifiedEditor', 'factVerification', 'protectCreativity'] as const;
  const selects = ['conciseness', 'severityGate', 'autoRoute'] as const;
  const textareas = ['rubric', 'gptRolePrompt', 'geminiRolePrompt'] as const;
  const presets = $<HTMLSelectElement>('#profiles');
  const quotaSelect = $<HTMLSelectElement>('#quotaFloor');
  let info: Info | undefined;
  let revision = 0;
  let busy = false;
  let msgTimer: ReturnType<typeof setTimeout> | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let queuedSave = false;

  function flashStatus(text: string, transient = false) {
    if (msgTimer) {
      clearTimeout(msgTimer);
      msgTimer = undefined;
    }
    msg.textContent = text;
    if (transient && text) {
      msgTimer = setTimeout(() => {
        if (msg.textContent === text) msg.textContent = '';
      }, 1600);
    }
  }

  function setQuotaFloorSelect(val: number) {
    const strVal = String(val);
    if (!Array.from(quotaSelect.options).some((opt) => opt.value === strVal)) {
      const opt = new Option(`${strVal}%`, strVal);
      quotaSelect.append(opt);
    }
    quotaSelect.value = strVal;
  }

  let shown = '';
  function showReview(data: Info) {
    const area = $('#review-area');
    const { approval, patch } = data;
    const key = [data.session?.id, approval?.token, patch?.digest, patch?.canApply, patch?.canUndo].join('/');
    if (key === shown) return;
    shown = key;
    area.replaceChildren();
    if (!approval && !patch) return;
    body.hidden = false;
    $('[data-control=expand]').setAttribute('aria-expanded', 'true');
    $('[data-control=expand] span').textContent = '−';
    function line(tag: string, text: string, action?: string) {
      const node = document.createElement(tag);
      node.textContent = text;
      if (action) node.dataset.control = action;
      area.append(node);
    }
    if (approval) {
      line('strong', 'Approve this run in a temporary copy?');
      line('small', approval.source);
      line('pre', approval.plan);
      line('small', 'Includes all execution and rework calls in this run. Only apply a reviewed diff to your project.');
      line('button', 'Approve preview', 'approve');
      line('button', 'Decline', 'stop');
    } else if (patch) {
      line('strong', 'Git snapshot ' + patch.base.slice(0, 10));
      line('pre', patch.diff || 'No tracked changes.');
      if (patch.canApply) line('button', 'Apply reviewed changes', 'apply');
      if (patch.canUndo) line('button', 'Undo before next run', 'undo');
      if (!patch.canApply && !patch.canUndo && patch.diff) line('small', 'Read-only diff. Application disabled.');
      line('button', patch.canUndo ? 'Forget undo' : 'Discard preview', 'discard');
    }
  }

  function paint(data: Info, reload: boolean) {
    showReview(data);
    $('#budget-warning').textContent = data.budgetWarning ?? '';
    const job = data.session;
    const events = job?.events ?? [];
    const modelCalls = events.filter((e) => e.provider !== 'user').length;
    const budget = job?.budget ?? data.limits.calls;
    const floor = data.limits.quotaFloor ?? 0;
    $('#run-state').textContent = job
      ? `${job.status} · ${modelCalls}/${budget}`
      : floor > 0
        ? `Limit ${budget} · Floor ${floor}%`
        : `Limit ${budget} calls`;
    $('[data-control=stop]').hidden = !job?.running;
    $('[data-control=report]').hidden = !job?.hasReport;
    $('#interject-bar').hidden = !job?.running;
    $('#run-activity').hidden = events.length === 0;
    const progress = $<HTMLProgressElement>('progress');
    progress.max = budget;
    progress.value = Math.min(budget, modelCalls);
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
    fields.disabled = !!job?.running;

    const qm = data.qualityMetrics;
    if (qm) {
      const rate = qm.firstPassRate === null ? '-' : `${qm.firstPassRate}%`;
      $('#q-stats-body').textContent =
        `Runs: ${qm.runs} · 1st-pass: ${rate} · Reworks: ${qm.reworkCount} · Exagg: ${qm.exaggerationsCaught} · Saved: ${qm.autoRouteSavedCalls}`;
    } else {
      $('#q-stats-body').textContent = 'Runs: 0';
    }

    if (reload || data.key !== info?.key) {
      for (const key of numeric) $<HTMLInputElement>('#' + key).value = String(data.limits[key]);
      setQuotaFloorSelect(data.limits.quotaFloor ?? 0);
      for (const key of checks) $<HTMLInputElement>('#' + key).checked = Boolean(data.limits[key]);
      for (const key of selects) $<HTMLSelectElement>('#' + key).value = String(data.limits[key]);
      for (const key of textareas) $<HTMLTextAreaElement>('#' + key).value = String(data.limits[key] ?? '');
      $<HTMLInputElement>('#profile-name').value = '';
      presets.replaceChildren(...data.profiles.map((p) => new Option(p, p)));
      for (const a of ['load', 'delete']) {
        $<HTMLButtonElement>('[data-control=' + a + ']').disabled = !data.profiles.length;
      }
    }
    info = data;
  }

  async function request(action = 'status', reload = false) {
    if (busy) {
      if (action === 'status') return;
      if (action === 'save' && !reload) {
        queuedSave = true;
        return;
      }
    }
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
        for (const key of textareas) limits[key] = $<HTMLTextAreaElement>('#' + key).value;
        for (const key of checks) limits[key] = $<HTMLInputElement>('#' + key).checked;
        for (const key of selects) limits[key] = $<HTMLSelectElement>('#' + key).value;
        for (const key of numeric) {
          const input = $<HTMLInputElement>('#' + key);
          if (!input.reportValidity()) return;
          limits[key] = input.valueAsNumber;
        }
        limits.quotaFloor = Number(quotaSelect.value || 0);
        args.limits = limits as unknown as Policy;
      } else if (action === 'load' || action === 'delete') {
        args.name = presets.value;
      }
      const raw = await call('app_controls', args) as {
        _meta?: Partial<Info>;
        structuredContent?: Info;
        isError?: boolean;
        content?: { text: string }[];
      };
      if (seq !== revision) return;
      if (raw.isError) throw new Error(raw.content?.[0]?.text || 'Could not update controls.');
      const data = { ...(raw.structuredContent ?? (raw as Info)), ...raw._meta };
      if (!data.limits) return;
      if (action === 'report' && !data.report) throw new Error('Host did not return the private report.');
      if (action === 'report' && data.report) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([data.report], { type: 'text/markdown;charset=utf-8' }));
        a.download = 'BiMo-' + data.session?.id + '.md';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      }
      delete data.report;
      paint(data, reload || action === 'load' || action === 'balanced' || action === 'preset' || action === 'delete');
      if (action === 'interject') $<HTMLInputElement>('#interject-input').value = '';
      if (action === 'load' || action === 'balanced') await refresh();
      if (action === 'save') flashStatus('Saved', true);
      else if (action === 'stop') flashStatus('Stopped', true);
      else if (action !== 'status') flashStatus('Done', true);
    } catch (e) {
      flashStatus(e instanceof Error ? e.message : String(e));
    } finally {
      if (seq === revision) busy = false;
      if (queuedSave && !busy) {
        queuedSave = false;
        void request('save', false);
      }
    }
  }

  fields.addEventListener('change', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target || target.id === 'profile-name' || target.id === 'profiles') return;
    flashStatus('');
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      void request('save', false);
    }, 150);
  });

  $('#interject-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void request('interject', true);
    }
  });

  box.addEventListener('click', (e) => {
    const btn = (e.target as Element).closest<HTMLButtonElement>('[data-control]');
    if (!btn) return;
    const action = btn.dataset.control!;
    if (saveTimer && action !== 'expand') {
      clearTimeout(saveTimer);
      saveTimer = undefined;
    }
    flashStatus('');
    if (action === 'expand') {
      body.hidden = !body.hidden;
      btn.setAttribute('aria-expanded', String(!body.hidden));
      $('[data-control=expand] span').textContent = body.hidden ? '+' : '−';
      if (!body.hidden) void request('status', true);
    } else {
      void request(action, false);
    }
  });

  setInterval(() => {
    if (box.isConnected && !document.hidden && (!body.hidden || info?.session?.running)) void request();
  }, 1300);

  return {
    mount(root: HTMLElement) {
      root.querySelector('.footer-line')?.before(box);
      if (!info) void request();
    },
    request,
    forget() {
      ++revision;
      busy = false;
      if (info) paint({ ...info, session: undefined, approval: undefined }, false);
      void request();
    },
  };
}
