// AI Providers panel: per-agent provider, model, endpoint, auth reference,
// advanced runtime options, and fallback bindings.
// Talks to the same-origin Next.js API; when unreachable it degrades to a
// read-only notice and the scripted simulation keeps running untouched.
import { AGENTS, TIERS } from '../sim/org.js';

const API = '/api/config';
const API_TEST = '/api/config/test';

const FALLBACK_PROVIDERS = [
  { id: 'openai', label: 'OpenAI', defaultAuthMode: 'env', supportedAuthModes: ['env'], defaultKeyEnv: 'OPENAI_API_KEY', supportsResponsesApi: true, providerFields: ['responsesApi'] },
  { id: 'openai-compatible', label: 'OpenAI-Compatible Gateway', defaultAuthMode: 'env', supportedAuthModes: ['env', 'none'], defaultKeyEnv: 'OPENAI_API_KEY', needsBaseUrl: true, supportsResponsesApi: false, providerFields: ['preset'] },
  { id: 'anthropic', label: 'Anthropic', defaultAuthMode: 'env', supportedAuthModes: ['env'], defaultKeyEnv: 'ANTHROPIC_API_KEY', supportsResponsesApi: false, providerFields: [] },
  { id: 'google', label: 'Google Gemini', defaultAuthMode: 'env', supportedAuthModes: ['env'], defaultKeyEnv: 'GOOGLE_API_KEY', supportsResponsesApi: false, providerFields: ['apiVersion'] },
  { id: 'ollama', label: 'Ollama (Local / Remote)', defaultAuthMode: 'none', supportedAuthModes: ['none', 'env'], defaultKeyEnv: null, supportsResponsesApi: false, providerFields: [] },
  { id: 'custom', label: 'Custom OpenAI-Compatible URL', defaultAuthMode: 'env', supportedAuthModes: ['env', 'none'], defaultKeyEnv: 'CUSTOM_LLM_API_KEY', needsBaseUrl: true, supportsResponsesApi: false, providerFields: [] },
  { id: 'azure-openai', label: 'Azure OpenAI', defaultAuthMode: 'env', supportedAuthModes: ['env'], defaultKeyEnv: 'AZURE_OPENAI_API_KEY', supportsResponsesApi: true, providerFields: ['azureDeployment', 'azureInstanceName', 'apiVersion', 'responsesApi'] },
  { id: 'aws-bedrock', label: 'AWS Bedrock Converse', defaultAuthMode: 'aws-chain', supportedAuthModes: ['aws-chain', 'env'], defaultKeyEnv: null, supportsResponsesApi: false, providerFields: ['awsRegion', 'awsProfile', 'awsApplicationInferenceProfile'] },
];

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clone = (o) => (typeof structuredClone === 'function' ? structuredClone(o) : JSON.parse(JSON.stringify(o)));

function formatHeaderSecretsText(rec) {
  if (!rec || typeof rec !== 'object') return '';
  return Object.entries(rec)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function parseHeaderSecretsText(raw) {
  const out = {};
  for (const line of String(raw || '').split(/\r?\n|,/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) throw new Error(`Invalid header secret mapping "${trimmed}" — use Header-Name=ENV_VAR_NAME`);
    const name = trimmed.slice(0, eq).trim();
    const envVar = trimmed.slice(eq + 1).trim();
    if (!name || !envVar) throw new Error(`Invalid header secret mapping "${trimmed}" — use Header-Name=ENV_VAR_NAME`);
    out[name] = envVar;
  }
  return Object.keys(out).length ? out : undefined;
}

function formatHeadersJson(rec) {
  if (!rec || typeof rec !== 'object' || Object.keys(rec).length === 0) return '';
  return JSON.stringify(rec);
}

function parseHeadersJson(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('Non-secret headers must be valid JSON object, e.g. {"X-Client":"office"}');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Non-secret headers must be a JSON object mapping header names to strings');
  }
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    out[String(k)] = String(v);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Prunes provider-exclusive fields that are invalid when switching to `nextProvider`. */
export function pruneIncompatibleProviderFields(binding, nextProvider, providersCatalog = FALLBACK_PROVIDERS) {
  if (!binding || !nextProvider) return;
  const info = providersCatalog.find((p) => p.id === nextProvider);
  if (nextProvider !== 'openai-compatible') delete binding.preset;
  if (nextProvider !== 'azure-openai') {
    delete binding.azureDeployment;
    delete binding.azureInstanceName;
  }
  if (nextProvider !== 'azure-openai' && nextProvider !== 'google') {
    delete binding.apiVersion;
  }
  if (nextProvider !== 'aws-bedrock') {
    delete binding.awsRegion;
    delete binding.awsProfile;
    delete binding.awsApplicationInferenceProfile;
  }
  if (info && !info.supportsResponsesApi) {
    delete binding.responsesApi;
  }
  if (info && Array.isArray(info.supportedAuthModes) && binding.authMode && !info.supportedAuthModes.includes(binding.authMode)) {
    delete binding.authMode;
  }
  return binding;
}

export class AIPanel {
  constructor(ui) {
    this.ui = ui;
    this.state = 'loading'; // loading | ready | offline
    this.providers = FALLBACK_PROVIDERS;
    this.presets = [];
    this.endpointPolicy = null;
    this.liveRuns = false;
    this.source = null;
    this.storage = null;
    this.storageUrl = null;
    this.warnings = [];
    this.errors = [];
    this.draft = { tiers: {}, agents: {} };
    this.statuses = {};
    this.probes = {};
    this.expandedScopes = new Set();
    this.configured = false;
    this.shell = typeof document !== 'undefined' ? document.querySelector('#ai-shell') : null;
    if (this.shell) {
      this.shell.addEventListener('click', (e) => this.onClick(e));
      this.shell.addEventListener('change', (e) => this.onChange(e));
    }
  }

  providerInfo(id) {
    return this.providers.find((p) => p.id === id) || null;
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
      this.presets = body.presets || [];
      this.endpointPolicy = body.endpointPolicy || null;
      this.liveRuns = Boolean(body.liveRuns);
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
        const hint =
          status === 401 || status === 403
            ? ' (sign in as an operator in /console first)'
            : '';
        this.errors = [(body?.error || `save failed (HTTP ${status})`) + hint];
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
    const agentId = scope.startsWith('agent:') ? scope.slice(6) : null;
    const binding = agentId ? this.effectiveBinding(agentId) : this.scopeBinding(scope);
    if (!binding || !binding.provider || !binding.model) {
      this.probes[scope] = { state: 'bad', text: 'set a provider and model first' };
      this.paintProbe(scope);
      return;
    }
    this.probes[scope] = { state: 'busy', text: 'testing…' };
    this.paintProbe(scope);
    try {
      const { status, body } = await this.request(API_TEST, {
        method: 'POST',
        body: JSON.stringify({ agentId, scope, binding }),
      });
      if (body && typeof body.ok === 'boolean') {
        if (body.ok) {
          const warnText = !body.toolCalling && body.remediation ? ` — ${body.remediation}` : '';
          this.probes[scope] = {
            state: body.toolCalling ? 'ok' : 'warn',
            text: `${body.latencyMs} ms · tools ${body.toolCalling ? '✓' : '✗'}${warnText}`,
          };
        } else {
          const rem = body.remediation ? ` (${body.remediation})` : '';
          this.probes[scope] = {
            state: 'bad',
            text: `${body.error || `failed (HTTP ${status})`}${rem}`,
          };
        }
      } else {
        const authHint = status === 401 || status === 403 ? ' — operator sign-in required (/console)' : '';
        this.probes[scope] = { state: 'bad', text: `${body?.error || `failed (HTTP ${status})`}${authHint}` };
      }
    } catch (err) {
      this.probes[scope] = { state: 'bad', text: err.message };
    }
    this.paintProbe(scope);
  }

  // ---- draft & non-destructive field editing ----------------------------

  /** Stable id suffix for a scope: the agent id, or the scope with ':' → '-'. */
  scopeSlug(scope) {
    return scope.startsWith('agent:') ? scope.slice(6) : scope.replace(':', '-');
  }

  /**
   * Computes the full effective binding inherited by an agent across
   * `default -> tier -> status`, preserving advanced fields & fallback so
   * editing a basic field never strips advanced configuration.
   */
  inheritedBinding(agentId) {
    const agentDef = AGENTS.find((a) => a.id === agentId);
    const tierKey = agentDef ? String(agentDef.tier) : null;
    const layers = [
      this.draft.default,
      tierKey ? this.draft.tiers?.[tierKey] : undefined,
    ].filter(Boolean);

    let provider;
    for (const l of layers) if (l.provider) provider = l.provider;

    const merged = {};
    for (const l of layers) {
      if (!l.provider || l.provider === provider) {
        Object.assign(merged, clone(l));
      } else {
        if (l.temperature !== undefined) merged.temperature = l.temperature;
        if (l.maxTokens !== undefined) merged.maxTokens = l.maxTokens;
        if (l.fallback !== undefined) merged.fallback = clone(l.fallback);
      }
    }

    if (!merged.provider) {
      const s = this.statuses[agentId];
      if (!s || !s.provider) return undefined;
      const fromStatus = { provider: s.provider, model: s.model };
      if (s.baseUrl) fromStatus.baseUrl = s.baseUrl;
      if (s.authMode) fromStatus.authMode = s.authMode;
      if (s.apiKeyEnv) fromStatus.apiKeyEnv = s.apiKeyEnv;
      if (s.temperature !== null && s.temperature !== undefined) fromStatus.temperature = s.temperature;
      if (s.maxTokens !== null && s.maxTokens !== undefined) fromStatus.maxTokens = s.maxTokens;
      return fromStatus;
    }
    return merged;
  }

  /** Effective binding displayed for an agent row (own override if present, else inherited). */
  effectiveBinding(id) {
    const own = this.draft.agents[id];
    if (own) return own;
    return this.inheritedBinding(id);
  }

  scopeBinding(scope, create = false) {
    if (scope === 'default') {
      if (create && !this.draft.default) this.draft.default = {};
      return this.draft.default;
    }
    const [kind, key] = scope.split(':');
    const bucket = kind === 'tier' ? this.draft.tiers : this.draft.agents;
    if (!bucket[key] && create) {
      // Materialize from inherited binding on first edit of an agent row so basic edits
      // preserve provider/model and any inherited advanced/fallback fields.
      if (kind === 'agent') {
        const inherited = this.inheritedBinding(key);
        bucket[key] = inherited ? clone(inherited) : {};
      } else {
        bucket[key] = {};
      }
    }
    return bucket[key];
  }

  deleteScopeIfEmpty(scope, binding) {
    if (!binding || Object.keys(binding).length > 0) return;
    if (scope === 'default') delete this.draft.default;
    else if (scope.startsWith('tier:')) delete this.draft.tiers[scope.slice(5)];
    else if (scope.startsWith('agent:')) delete this.draft.agents[scope.slice(6)];
  }

  /** Applies one field edit to `scope` without erasing unrelated basic/advanced/fallback fields. */
  applyFieldChange(scope, key, rawValue, isFallback = false) {
    if (this.state !== 'ready') return;
    const binding = this.scopeBinding(scope, true);
    if (!binding) return;

    if (isFallback) {
      if (!binding.fallback) binding.fallback = {};
      const fb = binding.fallback;
      if (rawValue === '') {
        delete fb[key];
      } else if (key === 'temperature') {
        fb.temperature = Number(rawValue);
      } else if (key === 'maxTokens') {
        fb.maxTokens = Math.trunc(Number(rawValue));
      } else {
        fb[key] = rawValue;
        if (key === 'provider') pruneIncompatibleProviderFields(fb, rawValue, this.providers);
        if (key === 'authMode' && rawValue !== 'env') delete fb.apiKeyEnv;
      }
      if (!fb.provider && !fb.model && Object.keys(fb).length === 0) {
        delete binding.fallback;
      } else if (key === 'provider' && rawValue === '') {
        delete binding.fallback;
      }
      return;
    }

    if (key === 'headersJson') {
      const parsed = parseHeadersJson(rawValue);
      if (parsed) binding.headers = parsed;
      else delete binding.headers;
      this.deleteScopeIfEmpty(scope, binding);
      return;
    }

    if (key === 'headerSecretsText') {
      const parsed = parseHeaderSecretsText(rawValue);
      if (parsed) binding.headerSecrets = parsed;
      else delete binding.headerSecrets;
      this.deleteScopeIfEmpty(scope, binding);
      return;
    }

    if (key === 'responsesApi') {
      if (rawValue === '') delete binding.responsesApi;
      else binding.responsesApi = rawValue === 'true';
      this.deleteScopeIfEmpty(scope, binding);
      return;
    }

    if (rawValue === '') {
      delete binding[key];
      if (key === 'provider') {
        // Clearing provider on a tier or agent row resets the override cleanly
        if (scope.startsWith('agent:')) delete this.draft.agents[scope.slice(6)];
        else if (scope.startsWith('tier:')) delete this.draft.tiers[scope.slice(5)];
        else if (scope === 'default') delete this.draft.default;
        return;
      }
    } else if (key === 'temperature') {
      binding.temperature = Number(rawValue);
    } else if (key === 'maxTokens') {
      binding.maxTokens = Math.trunc(Number(rawValue));
    } else if (key === 'preset') {
      binding.preset = rawValue;
      const preset = this.presets.find((p) => p.id === rawValue);
      if (preset) {
        binding.provider = 'openai-compatible';
        binding.baseUrl = preset.baseUrl;
        if (binding.authMode !== 'none') binding.apiKeyEnv = preset.apiKeyEnv;
        if (!binding.model) binding.model = preset.exampleModel;
      }
    } else {
      binding[key] = rawValue;
      if (key === 'provider') {
        pruneIncompatibleProviderFields(binding, rawValue, this.providers);
      }
      if (key === 'authMode' && rawValue !== 'env') {
        delete binding.apiKeyEnv;
      }
    }

    this.deleteScopeIfEmpty(scope, binding);
  }

  onChange(e) {
    const fbField = e.target.closest('[data-fb]');
    const field = e.target.closest('[data-k]');
    const row = e.target.closest('[data-scope]');
    if ((!field && !fbField) || !row) return;
    if (this.state !== 'ready') return;

    const scope = row.dataset.scope;
    const key = fbField ? fbField.dataset.fb : field.dataset.k;
    const value = (fbField || field).value;

    try {
      this.errors = [];
      this.applyFieldChange(scope, key, value, Boolean(fbField));
    } catch (err) {
      this.errors = [err.message];
      this.render();
      return;
    }

    const header = row.querySelector('[data-role="source"]');
    if (header) header.textContent = 'edited';

    // Re-render when switching provider, preset, or authMode so conditional fields update cleanly.
    if (key === 'provider' || key === 'preset' || key === 'authMode') {
      this.render();
    }
  }

  onClick(e) {
    const advBtn = e.target.closest('[data-adv-toggle]');
    if (advBtn) {
      const scope = advBtn.dataset.advToggle;
      if (this.expandedScopes.has(scope)) this.expandedScopes.delete(scope);
      else this.expandedScopes.add(scope);
      this.render();
      return;
    }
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
    const policyBanner = this.endpointPolicy
      ? `<div class="aihint" data-testid="ai-endpoint-policy">Outbound policy: HTTPS required for remote hosts · local endpoints ${this.endpointPolicy.allowLocal ? 'allowed' : 'blocked (set DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true)'} · private IPs ${this.endpointPolicy.allowPrivate ? 'allowed' : 'blocked'}.</div>`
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
      <p class="aihint">Credentials stay server-side — reference env vars via <code>apiKeyEnv</code> / <code>headerSecrets</code>, use keyless mode for permitted local servers, or use AWS's standard credential chain for Bedrock.
        Precedence: agent override → tier default → global default → <code>DEEPAGENTS_MODEL</code>.</p>
      ${policyBanner}
      ${err}${warn}
      <h3>Global default</h3>
      ${this.row('default', 'Global default', 'every agent unless a tier or agent overrides it', this.draft.default)}
      <h3>Tier defaults</h3>
      ${Object.entries(TIERS).map(([tier, label]) => this.row(`tier:${tier}`, `Tier ${tier}`, label, this.draft.tiers[tier])).join('')}
      <h3>Agents <span style="text-transform:none;letter-spacing:0;color:var(--mute)">(one provider, model, endpoint, auth &amp; fallback each)</span></h3>
      ${AGENTS.map((a) => this.row(`agent:${a.id}`, `${a.name} · ${a.role}`, `tier ${a.tier}`, this.effectiveBinding(a.id), a.id)).join('')}`;
  }

  authBadgeHtml(agentId) {
    if (!agentId) return '';
    const st = this.statuses[agentId];
    if (!st || !st.provider) return '<span class="mid">unconfigured</span>';
    if (st.configured) {
      if (st.authMode === 'none') return '<span class="ok">keyless local</span>';
      if (st.authMode === 'aws-chain') return `<span class="ok">${esc(st.credentialSource || 'aws-chain')}${st.keyHint ? ` (${esc(st.keyHint)})` : ''}</span>`;
      return `<span class="ok">key ${esc(st.keyHint || 'set')}</span>`;
    }
    const reason = st.configurationNote || (st.apiKeyEnv ? `no key: ${st.apiKeyEnv}` : 'not configured');
    return `<span class="mid" title="${esc(reason)}">${esc(reason.length > 44 ? `${reason.slice(0, 43)}…` : reason)}</span>`;
  }

  row(scope, title, subtitle, binding, agentId) {
    const b = binding || {};
    const ownOverride = agentId ? Boolean(this.draft.agents[agentId]) : Boolean(binding);
    const status = agentId ? this.statuses[agentId] : null;
    const source = agentId
      ? ownOverride
        ? 'agent'
        : status?.source || '—'
      : scope === 'default'
        ? 'default'
        : 'tier';

    const pInfo = this.providerInfo(b.provider);
    const supportedAuthModes = pInfo?.supportedAuthModes || ['env', 'none', 'aws-chain'];
    const effectiveAuth = b.authMode || pInfo?.defaultAuthMode || 'env';

    const providerOptions = [`<option value=""${b.provider ? '' : ' selected'}>— inherit —</option>`]
      .concat(this.providers.map((p) => `<option value="${esc(p.id)}"${b.provider === p.id ? ' selected' : ''}>${esc(p.label)}</option>`))
      .join('');

    const authOptions = [
      ['', `auto (${pInfo?.defaultAuthMode || 'env'})`],
      ...supportedAuthModes.map((m) => [
        m,
        m === 'env' ? 'env var API key' : m === 'none' ? 'keyless local' : 'AWS credential chain',
      ]),
    ]
      .map(([val, lbl]) => `<option value="${esc(val)}"${(b.authMode || '') === val ? ' selected' : ''}>${esc(lbl)}</option>`)
      .join('');

    const presetSelect =
      b.provider === 'openai-compatible' && this.presets.length
        ? `<label>Compatible preset<select data-k="preset" data-testid="preset-${this.scopeSlug(scope)}">
            <option value=""${b.preset ? '' : ' selected'}>— custom compatible URL —</option>
            ${this.presets.map((pr) => `<option value="${esc(pr.id)}"${b.preset === pr.id ? ' selected' : ''}>${esc(pr.label)}</option>`).join('')}
          </select></label>`
        : '';

    const probe = this.probes[scope];
    const slug = this.scopeSlug(scope);
    const isExpanded = this.expandedScopes.has(scope);
    const fb = b.fallback || {};
    const fbSummary = fb.provider && fb.model ? `${fb.provider}/${fb.model}` : status?.fallbackLabel || '';

    const effectiveChip =
      agentId && status?.provider
        ? `<span class="src" data-testid="effective-${slug}" title="Effective model">${esc(status.label)}</span>`
        : '';

    return `<div class="airow" data-scope="${scope}" data-testid="ai-row-${slug}">
      <div class="aihead">
        <b>${esc(title)}</b><span style="color:var(--mute);font-size:11px">${esc(subtitle)}</span>
        ${effectiveChip}
        <span class="src" data-role="source" title="Binding inheritance source">${esc(source || '—')}</span>
        ${this.authBadgeHtml(agentId)}
        ${fbSummary ? `<span class="src" data-testid="fb-badge-${slug}" title="Configured fallback">fb: ${esc(fbSummary)}</span>` : ''}
        <span class="probe ${probe ? probe.state : ''}" data-testid="probe-${slug}">${probe ? esc(probe.text) : ''}</span>
        <button type="button" data-adv-toggle="${scope}" data-testid="adv-toggle-${slug}" style="padding:2px 8px;font-size:11px">${isExpanded ? 'Hide advanced' : 'Advanced'}</button>
        <button type="button" data-test="${scope}" data-testid="test-${slug}" style="padding:2px 8px;font-size:11px">Test</button>
        ${agentId && this.draft.agents[agentId] ? `<button type="button" data-clear="${agentId}" data-testid="clear-${agentId}" style="padding:2px 8px;font-size:11px" title="Remove this agent override">Clear</button>` : ''}
      </div>
      <div class="aigrid">
        <label>Provider<select data-k="provider">${providerOptions}</select></label>
        <label>Model<input data-k="model" value="${esc(b.model)}" placeholder="${esc(pInfo?.exampleModel || 'gpt-4.1-mini')}"></label>
        ${presetSelect}
        <label class="full">Base URL<input data-k="baseUrl" value="${esc(b.baseUrl)}" placeholder="${esc(pInfo?.defaultBaseUrl || 'https://api.example.com/v1')}"></label>
        <label>Auth mode<select data-k="authMode" data-testid="auth-mode-${slug}">${authOptions}</select></label>
        <label>Key env var<input data-k="apiKeyEnv" value="${esc(b.apiKeyEnv)}" placeholder="${esc(effectiveAuth === 'env' ? pInfo?.defaultKeyEnv || 'OPENAI_API_KEY' : `unused (${effectiveAuth})`)}"${effectiveAuth !== 'env' ? ' disabled' : ''}></label>
        <label>Temperature<input data-k="temperature" type="number" min="0" max="2" step="0.1" value="${b.temperature ?? ''}" placeholder="0"></label>
      </div>
      ${pInfo?.note ? `<div class="aihint" style="margin:4px 0 0">${esc(pInfo.note)}</div>` : ''}
      ${isExpanded ? this.renderAdvancedSection(scope, slug, b, pInfo) : ''}
    </div>`;
  }

  renderAdvancedSection(scope, slug, b, pInfo) {
    const fb = b.fallback || {};
    const fbProviderOptions = [`<option value=""${fb.provider ? '' : ' selected'}>— no fallback —</option>`]
      .concat(this.providers.map((p) => `<option value="${esc(p.id)}"${fb.provider === p.id ? ' selected' : ''}>${esc(p.label)}</option>`))
      .join('');

    const azureFields =
      b.provider === 'azure-openai'
        ? `<label>Azure deployment<input data-k="azureDeployment" data-testid="azure-dep-${slug}" value="${esc(b.azureDeployment)}" placeholder="gpt-41-prod"></label>
           <label>Azure resource name<input data-k="azureInstanceName" value="${esc(b.azureInstanceName)}" placeholder="my-azure-openai"></label>
           <label>API version<input data-k="apiVersion" value="${esc(b.apiVersion)}" placeholder="2024-10-21"></label>`
        : b.provider === 'google'
          ? `<label>API version<input data-k="apiVersion" value="${esc(b.apiVersion)}" placeholder="v1beta"></label>`
          : '';

    const awsFields =
      b.provider === 'aws-bedrock'
        ? `<label>AWS region<input data-k="awsRegion" data-testid="aws-region-${slug}" value="${esc(b.awsRegion)}" placeholder="us-east-1"></label>
           <label>AWS profile (optional)<input data-k="awsProfile" value="${esc(b.awsProfile)}" placeholder="default"></label>
           <label class="full">Inference profile ARN (optional)<input data-k="awsApplicationInferenceProfile" value="${esc(b.awsApplicationInferenceProfile)}" placeholder="arn:aws:bedrock:..."></label>`
        : '';

    const responsesApiField = pInfo?.supportsResponsesApi
      ? `<label>Responses API<select data-k="responsesApi">
           <option value=""${b.responsesApi === undefined ? ' selected' : ''}>default (off)</option>
           <option value="true"${b.responsesApi === true ? ' selected' : ''}>enabled</option>
           <option value="false"${b.responsesApi === false ? ' selected' : ''}>disabled</option>
         </select></label>`
      : '';

    return `<div class="aiadv" data-testid="adv-panel-${slug}" style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--line)">
      <div class="aigrid">
        <label>Max tokens<input data-k="maxTokens" data-testid="max-tokens-${slug}" type="number" min="1" max="400000" step="1" value="${b.maxTokens ?? ''}" placeholder="4096"></label>
        ${responsesApiField}
        ${azureFields}
        ${awsFields}
        <label class="full">Non-secret headers (JSON)<input data-k="headersJson" data-testid="headers-json-${slug}" value="${esc(formatHeadersJson(b.headers))}" placeholder='{"X-Client":"3d-office"}'></label>
        <label class="full">Secret header env refs (Header=ENV_VAR)<input data-k="headerSecretsText" data-testid="header-secrets-${slug}" value="${esc(formatHeaderSecretsText(b.headerSecrets))}" placeholder="X-Custom-Auth=MY_GATEWAY_SECRET_ENV"></label>
      </div>
      <div style="margin-top:8px;font-size:11px;color:var(--mute);font-weight:600">Fallback model (used on retry exhaustion / open circuit)</div>
      <div class="aigrid" style="margin-top:4px">
        <label>Fallback provider<select data-fb="provider" data-testid="fb-provider-${slug}">${fbProviderOptions}</select></label>
        <label>Fallback model<input data-fb="model" data-testid="fb-model-${slug}" value="${esc(fb.model)}" placeholder="claude-sonnet-4-5"></label>
        <label class="full">Fallback Base URL<input data-fb="baseUrl" data-testid="fb-baseurl-${slug}" value="${esc(fb.baseUrl)}" placeholder="optional"></label>
        <label>Fallback key env<input data-fb="apiKeyEnv" data-testid="fb-keyenv-${slug}" value="${esc(fb.apiKeyEnv)}" placeholder="ANTHROPIC_API_KEY"></label>
        ${fb.provider === 'azure-openai' ? `<label>Fallback deployment<input data-fb="azureDeployment" value="${esc(fb.azureDeployment)}" placeholder="deployment"></label>` : ''}
        ${fb.provider === 'aws-bedrock' ? `<label>Fallback AWS region<input data-fb="awsRegion" value="${esc(fb.awsRegion)}" placeholder="us-east-1"></label>` : ''}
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
    if (typeof document === 'undefined') return;
    const el = document.querySelector(`[data-testid="probe-${this.scopeSlug(scope)}"]`);
    const probe = this.probes[scope];
    if (!el) return;
    el.className = `probe ${probe ? probe.state : ''}`;
    el.textContent = probe ? probe.text : '';
  }

  paintBadges() {
    if (typeof document === 'undefined') return;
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
    const cred = s.configured
      ? s.authMode === 'none'
        ? 'keyless'
        : s.authMode === 'aws-chain'
          ? s.credentialSource || 'aws-chain'
          : `key ${s.keyHint}`
      : s.configurationNote || `missing ${s.apiKeyEnv || 'credential'}`;
    const fb = s.fallbackLabel ? ` · fb ${s.fallbackLabel}` : '';
    return `${s.label} · ${cred} · via ${s.source}${fb}`;
  }
}
