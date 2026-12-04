// AI Providers panel: one provider/model/endpoint/key binding per office agent.
// Talks to the same-origin Next.js API; when it is unreachable the panel
// degrades to a read-only notice and the simulation keeps running untouched.
import { AGENTS, TIERS } from '../sim/org.js';

const API = '/api/config';
const API_TEST = '/api/config/test';

const FALLBACK_PROVIDERS = [
  { id: 'openai', label: 'OpenAI' },
  { id: 'openai-compatible', label: 'OpenAI-compatible gateway' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'google', label: 'Google Gemini' },
  { id: 'ollama', label: 'Ollama' },
  { id: 'custom', label: 'Custom endpoint' },
];

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clone = (o) => (typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o)));

export class AIPanel {
  constructor(ui) {
    this.ui = ui;
    this.state = 'loading'; // loading | ready | offline
    this.providers = FALLBACK_PROVIDERS;
    this.source = null;
    this.storage = null;
    this.storageUrl = null;
    this.warnings = [];
    this.errors = [];
    this.draft = { tiers: {}, agents: {} };
    this.statuses = {};
    this.probes = {};
    this.configured = false;
    this.shell = document.querySelector('#ai-shell');
    if (this.shell) {
      this.shell.addEventListener('click', (e) => this.onClick(e));
      this.shell.addEventListener('change', (e) => this.onChange(e));
    }
  }

  // ---- data -------------------------------------------------------------

  async request(path, init) {
    const res = await fetch(path, {
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      ...init,
    });
    const type = res.headers.get('content-type') || '';
    if (!type.includes('application/json')) throw new Error('no API here');
    return { status: res.status, body: await res.json() };
  }

  async load() {
    try {
      const { body } = await this.request(API);
      if (body?.ok !== true) throw new Error('API said no');
      this.providers = body.providers?.length ? body.providers : FALLBACK_PROVIDERS;
      this.draft = clone(body.config || {});
      this.draft.tiers = this.draft.tiers || {};
      this.draft.agents = this.draft.agents || {};
      this.statuses = Object.fromEntries((body.agents || []).map((a) => [a.id, a]));
      this.source = body.source || null;
      this.storage = body.storage || null;
      this.storageUrl = body.storageUrl || null;
      this.warnings = body.warnings || [];
      this.configured = Boolean(body.configured);
      this.state = 'ready';
      this.errors = [];
      this.probes = {};
      for (const [key, probe] of Object.entries(body.probes || {})) this.probes[key] = this.probeView(probe);
    } catch {
      this.state = 'offline';
      this.probes = {};
    }
    this.render();
    this.paintBadges();
    this.ui?.renderMode();
  }

  async save() {
    if (this.state !== 'ready') return;
    try {
      const { status, body } = await this.request(API, { method: 'PUT', body: JSON.stringify(this.draft) });
      if (!body?.ok) {
        this.errors = [body?.error || `save failed (HTTP ${status})`];
        this.render();
        return;
      }
      this.errors = [];
      this.ui?.toast('Provider bindings saved to sqlite');
      await this.load();
    } catch (err) {
      this.errors = [err.message];
      this.render();
    }
  }

  async test(scope) {
    const binding = this.scopeBinding(scope);
    const agentId = scope.startsWith('agent:') ? scope.slice(6) : null;
    if (!binding.provider || !binding.model) {
      this.probes[scope] = { state: 'bad', text: 'set a provider and model first' };
      this.paintProbe(scope);
      return;
    }
    this.probes[scope] = { state: 'busy', text: 'testing…' };
    this.paintProbe(scope);
    try {
      const { status, body } = await this.request(API_TEST, { method: 'POST', body: JSON.stringify({ agentId, binding }) });
      if (body && typeof body.ok === 'boolean') {
        this.probes[scope] = body.ok
          ? { state: body.toolCalling ? 'ok' : 'warn', text: `${body.latencyMs} ms · tools ${body.toolCalling ? '✓' : '✗'}` }
          : { state: 'bad', text: body.error || `failed (HTTP ${status})` };
      } else {
        this.probes[scope] = { state: 'bad', text: body?.error || `failed (HTTP ${status})` };
      }
    } catch (err) {
      this.probes[scope] = { state: 'bad', text: err.message };
    }
    this.paintProbe(scope);
  }

  // ---- draft ------------------------------------------------------------

  /** Stable id suffix for a scope: the agent id, or the scope with ':' → '-'. */
  scopeSlug(scope) {
    return scope.startsWith('agent:') ? scope.slice(6) : scope.replace(':', '-');
  }

  scopeBinding(scope, create = false) {
    if (scope === 'default') {
      if (create && !this.draft.default) this.draft.default = {};
      return this.draft.default;
    }
    const [kind, key] = scope.split(':');
    const bucket = kind === 'tier' ? this.draft.tiers : this.draft.agents;
    if (!bucket[key] && create) bucket[key] = {};
    return bucket[key];
  }

  onChange(e) {
    const field = e.target.closest('[data-k]');
    const row = e.target.closest('[data-scope]');
    if (!field || !row) return;
    if (this.state !== 'ready') return;
    const scope = row.dataset.scope;
    const value = field.value;
    const binding = this.scopeBinding(scope, true);
    if (value === '') {
      if (binding) delete binding[field.dataset.k];
    } else if (field.dataset.k === 'temperature') {
      binding[field.dataset.k] = Number(value);
    } else {
      binding[field.dataset.k] = value;
    }
    if (binding && Object.keys(binding).length === 0) {
      // an override that no longer sets anything is the same as no override
      if (scope === 'default') delete this.draft.default;
      else if (scope.startsWith('tier:')) delete this.draft.tiers[scope.slice(5)];
      else if (scope.startsWith('agent:')) delete this.draft.agents[scope.slice(6)];
    }
    const header = row.querySelector('[data-role="source"]');
    if (header) header.textContent = 'edited';
  }

  onClick(e) {
    const testBtn = e.target.closest('[data-test]');
    if (testBtn) {
      this.test(testBtn.dataset.test);
      return;
    }
    const clearBtn = e.target.closest('[data-clear]');
    if (clearBtn) {
      const id = clearBtn.dataset.clear;
      delete this.draft.agents[id];
      this.render();
      return;
    }
    if (e.target.closest('#ai-reload')) this.load();
    if (e.target.closest('#ai-save')) this.save();
  }

  // ---- rendering --------------------------------------------------------

  render() {
    const shell = this.shell;
    if (!shell) return;
    if (this.state === 'offline') {
      shell.innerHTML = `<div class="ainotice" data-testid="ai-notice">Read-only: the <code>/api</code> routes are not reachable,
        so provider bindings cannot be edited here. Start the Next.js app with <code>npm run dev</code> and reload to configure keys and models.</div>
        <p class="aihint">Without the API the office stays in simulated mode: every agent runs on the scripted engine.</p>`;
      return;
    }
    if (this.state === 'loading') {
      shell.innerHTML = `<p class="aihint" data-testid="ai-loading">Loading provider bindings…</p>`;
      return;
    }
    const configured = AGENTS.filter((a) => this.statuses[a.id]?.configured).length;
    const err = this.errors.length
      ? `<div class="ainotice bad" data-testid="ai-error">${this.errors.map(esc).join('<br>')}</div>`
      : '';
    const warn = this.warnings.length
      ? `<div class="ainotice" data-testid="ai-warning">${this.warnings.map(esc).join('<br>')}</div>`
      : '';
    shell.innerHTML = `
      <div class="pbbar">
        <span class="badge" data-testid="ai-summary">${configured}/${AGENTS.length} configured</span>
        <span style="color:var(--mute)" data-testid="ai-storage">${esc(this.storageLabel())}</span>
        <span style="color:var(--mute)" data-testid="ai-source">${esc(this.source || 'file')}</span>
        <span style="flex:1"></span>
        <button id="ai-reload" data-testid="ai-reload">Reload</button>
        <button id="ai-save" class="primary" data-testid="ai-save">Save</button>
      </div>
      <p class="aihint">Keys are read from the environment only — each row names the variable, never the value.
        Resolution: agent override → tier default → global default → <code>DEEPAGENTS_MODEL</code>.</p>
      ${err}${warn}
      <h3>Global default</h3>
      ${this.row('default', 'Global default', 'every agent unless a tier or agent overrides it', this.draft.default)}
      <h3>Tier defaults</h3>
      ${Object.entries(TIERS).map(([tier, label]) => this.row(`tier:${tier}`, `Tier ${tier}`, label, this.draft.tiers[tier])).join('')}
      <h3>Agents <span style="text-transform:none;letter-spacing:0;color:var(--mute)">(one provider, model and endpoint each)</span></h3>
      ${AGENTS.map((a) => this.row(`agent:${a.id}`, `${a.name} · ${a.role}`, `tier ${a.tier}`, this.effectiveBinding(a.id), a.id)).join('')}`;
  }

  /** What the agent runs on right now: the saved status, used to prefill an empty override. */
  effectiveBinding(id) {
    const own = this.draft.agents[id];
    if (own) return own;
    const s = this.statuses[id];
    if (!s || !s.provider) return undefined;
    return { provider: s.provider, model: s.model, baseUrl: s.baseUrl ?? undefined, apiKeyEnv: s.apiKeyEnv ?? undefined, temperature: s.temperature ?? undefined };
  }

  row(scope, title, subtitle, binding, agentId) {
    const b = binding || {};
    const source = agentId ? this.statuses[agentId]?.source : scope === 'default' ? 'default' : 'tier';
    const keyState = agentId
      ? this.statuses[agentId]?.configured
        ? `<span class="ok">key ${esc(this.statuses[agentId].keyHint || 'set')}</span>`
        : `<span class="mid">no key: ${esc(this.statuses[agentId]?.apiKeyEnv || 'not set')}</span>`
      : '';
    const options = [`<option value=""${b.provider ? '' : ' selected'}>— inherit —</option>`]
      .concat(this.providers.map((p) => `<option value="${esc(p.id)}"${b.provider === p.id ? ' selected' : ''}>${esc(p.label)}</option>`))
      .join('');
    const probe = this.probes[scope];
    const slug = this.scopeSlug(scope);
    return `<div class="airow" data-scope="${scope}" data-testid="ai-row-${slug}">
      <div class="aihead">
        <b>${esc(title)}</b><span style="color:var(--mute);font-size:11px">${esc(subtitle)}</span>
        <span class="src" data-role="source">${esc(source || '—')}</span>${keyState}
        <span class="probe ${probe ? probe.state : ''}" data-testid="probe-${slug}">${probe ? esc(probe.text) : ''}</span>
        <button data-test="${scope}" data-testid="test-${slug}" style="padding:2px 8px;font-size:11px">Test</button>
        ${agentId && this.draft.agents[agentId] ? `<button data-clear="${agentId}" data-testid="clear-${agentId}" style="padding:2px 8px;font-size:11px" title="Remove this agent override">Clear</button>` : ''}
      </div>
      <div class="aigrid">
        <label>Provider<select data-k="provider">${options}</select></label>
        <label>Model<input data-k="model" value="${esc(b.model)}" placeholder="gpt-4.1-mini"></label>
        <label class="full">Base URL<input data-k="baseUrl" value="${esc(b.baseUrl)}" placeholder="https://api.example.com/v1"></label>
        <label>Key env var<input data-k="apiKeyEnv" value="${esc(b.apiKeyEnv)}" placeholder="OPENAI_API_KEY"></label>
        <label>Temperature<input data-k="temperature" type="number" min="0" max="2" step="0.1" value="${b.temperature ?? ''}" placeholder="0"></label>
      </div>
    </div>`;
  }

  /** Server-side probe row → the same compact state/text the Test button shows. */
  probeView(probe) {
    const when = probe.checkedAt ? new Date(probe.checkedAt) : null;
    const time = when && !Number.isNaN(when.getTime())
      ? when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';
    const state = probe.ok ? (probe.toolCalling ? 'ok' : 'warn') : 'bad';
    const text = probe.ok
      ? `${probe.latencyMs} ms · tools ${probe.toolCalling ? '✓' : '✗'}${time ? ` · ${time}` : ''}`
      : `${probe.error || 'failed'}${time ? ` · ${time}` : ''}`;
    return { state, text };
  }

  storageLabel() {
    if (!this.storage) return this.source || 'file';
    return `${this.storage}${this.storageUrl ? ` · ${this.storageUrl}` : ''}`;
  }

  paintProbe(scope) {
    const el = document.querySelector(`[data-testid="probe-${this.scopeSlug(scope)}"]`);
    const probe = this.probes[scope];
    if (!el) return;
    el.className = `probe ${probe ? probe.state : ''}`;
    el.textContent = probe ? probe.text : '';
  }

  paintBadges() {
    document.querySelectorAll('[data-ai-model]').forEach((el) => {
      const id = el.dataset.aiModel;
      el.textContent = this.badgeText(id);
      el.title = this.modelText(id);
      el.dataset.ok = this.statuses[id]?.configured ? '1' : '0';
    });
  }

  /** Short badge for the org tree. */
  badgeText(id) {
    if (this.state === 'offline') return 'sim';
    if (this.state !== 'ready') return '…';
    const s = this.statuses[id];
    if (!s || !s.provider) return 'unconfigured';
    return `${s.label}${s.configured ? ' ✓' : ' ⚠'}`;
  }

  /** Full label for the agent card. */
  modelText(id) {
    if (this.state === 'offline') return 'simulated (API offline)';
    if (this.state !== 'ready') return 'loading…';
    const s = this.statuses[id];
    if (!s || !s.provider) return 'unconfigured';
    const key = s.configured ? `key ${s.keyHint}` : `missing ${s.apiKeyEnv}`;
    return `${s.label} · ${key} · via ${s.source}`;
  }
}
