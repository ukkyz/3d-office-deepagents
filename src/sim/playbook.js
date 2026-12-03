// Builders: living playbook (markdown), Gherkin feature, Playwright spec + config.
import { AGENTS, ZONES, AGENT_BY_ID } from './org.js';

const q = (s) => String(s).replace(/\|/g, '\\|');
const table = (head, rows) =>
  [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.map(q).join(' | ')} |`)].join('\n');
const box = (b) => (b ? '[x]' : '[ ]');
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const TYPE = { new: 'New application', enhancement: 'Enhancement' };

const RACI = [
  ['Requirements & acceptance criteria', 'A', 'R', 'C', 'C', 'C', 'I', 'I', 'I'],
  ['Architecture & design', 'A', 'C', 'R', 'C', 'I', 'C', 'C', 'I'],
  ['Test design (RED)', 'I', 'C', 'I', 'C', 'A/R', 'I', 'I', 'I'],
  ['Implementation (GREEN) & refactor', 'I', 'C', 'C', 'A/R', 'C', 'C', 'I', 'I'],
  ['Verification (Playwright)', 'I', 'I', 'I', 'C', 'A/R', 'I', 'I', 'I'],
  ['Security & compliance', 'I', 'I', 'C', 'C', 'I', 'A/R', 'C', 'I'],
  ['Release & rollout', 'A', 'I', 'I', 'C', 'C', 'C', 'R', 'I'],
  ['Operate & feedback', 'I', 'C', 'I', 'C', 'I', 'I', 'A/R', 'I'],
  ['Playbook & governance', 'A', 'I', 'I', 'I', 'I', 'I', 'I', 'R'],
];

const STEP_LABEL = {
  test: 'Test design (RED)',
  build: 'Implementation (GREEN) & refactor',
  verify: 'Verification (Playwright E2E)',
  security: 'Security & compliance',
  gate: 'Exit gate',
};

export function buildPlaybook(c) {
  const { run } = c;
  const has = (k) => c.unlocked.has(k);
  const o = [];
  o.push(`# Delivery Playbook — ${run.title}`);
  o.push(`> **${run.id}** · ${TYPE[run.type]} · seed \`${run.seed}\` · playbook **${c.version}** · status **${c.status}** · ${run.date}`);

  if (has('charter')) {
    o.push('## 1. Charter');
    o.push(
      [
        `- **Request:** ${run.title}`,
        `- **Details:** ${run.details || '—'}`,
        `- **Classification:** ${TYPE[run.type]} · capability modules: ${run.modules.join(', ')}`,
        `- **Delivery model:** hierarchical multi-agent harness · TDD (RED → GREEN → REFACTOR) · ${run.iterations.length} iteration(s) · gates G1, G2, G3.n, G4`,
        `- **Definition of Done:** every acceptance criterion automated in Playwright and green · no open Sev-1/2 defect · security gate passed · go/no-go approved · playbook v1.0 archived`,
        run.type === 'enhancement'
          ? '- **Out of scope:** re-platforming the existing ERP core; behaviour changes outside the listed stories'
          : '- **Out of scope:** legacy data import unless listed in the requirements baseline',
      ].join('\n'),
    );
    o.push('## 2. Organization & RACI');
    o.push(
      table(
        ['Tier', 'Agent', 'Role', 'Reports to', 'Zone'],
        AGENTS.map((a) => [a.tier, a.name, a.role, a.boss ? AGENT_BY_ID[a.boss].name : '—', ZONES[a.zone].name]),
      ),
    );
    o.push('**RACI** (R = responsible, A = accountable, C = consulted, I = informed)');
    o.push(table(['Activity', 'Orch', 'Product', 'Arch', 'Eng', 'QA', 'Sec', 'Ops', 'PMO'], RACI));
  }

  if (has('requirements')) {
    o.push('## 3. Requirements Baseline');
    o.push(
      table(
        ['Story', 'Title', 'Priority', 'Points', 'Iteration'],
        run.stories.map((s) => [s.id, s.title, s.prio, s.points, s.iter]),
      ),
    );
    for (const s of run.stories) {
      o.push(`**${s.id} — ${s.title}** *(as ${s.role})*`);
      o.push(s.acs.map((a) => `- **${a.id}** ${a.t} — *Given* ${a.given}; *when* ${a.when}; *then* ${a.then}.`).join('\n'));
    }
  }

  if (has('architecture')) {
    o.push('## 4. Architecture & Design');
    o.push('**Components**');
    o.push(run.components.map((x) => `- ${x}`).join('\n'));
    o.push('**Data model (tables)**');
    o.push(run.tables.map((x) => `- \`${x}\``).join('\n'));
    o.push('**Non-functional requirements**');
    o.push(run.nfrs.map((x) => `- ${x}`).join('\n'));
    o.push('**Architecture decisions**');
    o.push(table(['ADR', 'Decision', 'Rationale'], run.adrs));
    o.push('**Threat model (STRIDE summary)**');
    o.push(
      [
        '- Spoofing → SSO + short-lived sessions',
        '- Tampering → server-side validation, signed audit entries',
        '- Repudiation → immutable audit trail',
        '- Information disclosure → field-level masking, least privilege',
        '- Denial of service → rate limits, pagination caps',
        '- Elevation of privilege → deny-by-default RBAC, tested negatively',
      ].join('\n'),
    );
  }

  if (has('iterationplan')) {
    o.push('## 5. Iteration Plan');
    o.push(
      table(
        ['Iteration', 'Stories', 'Tests', 'Exit criteria'],
        run.iterations.map((it) => [
          it.n,
          it.storyIds.join(', '),
          run.tests.filter((t) => t.iter === it.n).length,
          'All iteration tests green · security gate passed · gate G3.' + it.n + ' approved',
        ]),
      ),
    );
  }

  const started = run.iterations.filter((it) => it.status !== 'planned');
  if (started.length) {
    o.push('## 6. Iteration Log');
    for (const it of started) {
      o.push(`### Iteration ${it.n} — ${it.status}`);
      o.push(
        Object.keys(STEP_LABEL)
          .map((k) => {
            const st = it.steps[k] || { state: 'pending', note: '' };
            const tail = st.note ? ` — ${st.note}` : st.state === 'active' ? ' — in progress' : '';
            return `- ${box(st.state === 'done')} **${STEP_LABEL[k]}**${tail}`;
          })
          .join('\n'),
      );
    }
  }

  if (has('iterationplan')) {
    o.push('## 7. Test Traceability (live)');
    o.push(
      table(
        ['AC', 'Test', 'Story', 'Iter', 'Status'],
        run.tests.map((t) => [t.ac, `${t.id} ${t.title}`, t.story, t.iter, t.status.toUpperCase()]),
      ),
    );
  }

  if (c.gates.length) {
    o.push('## 8. Gate Register');
    o.push(
      table(
        ['Gate', 'Name', 'Owner', 'Result', 'Notes'],
        c.gates.map((g) => [g.id, g.name, AGENT_BY_ID[g.owner].name, g.result.toUpperCase(), g.notes || '']),
      ),
    );
    for (const g of c.gates.filter((x) => x.result !== 'in-review')) {
      o.push(`**${g.id} criteria:** ` + g.criteria.map((x) => `${box(true)} ${x}`).join(' · '));
    }
  }

  if (run.defects.length) {
    o.push('## 9. Defect & Finding Register');
    o.push(table(['ID', 'Iter', 'Kind', 'Description', 'Status'], run.defects.map((d) => [d.id, d.iter, d.kind, d.desc, d.status.toUpperCase()])));
  }

  if (has('architecture')) {
    o.push('## 10. Risk Register');
    o.push(table(['#', 'Risk & mitigation'], run.risks.map((r, i) => [`R${i + 1}`, r])));
  }

  if (has('release')) {
    const r = run.release;
    o.push('## 11. Release Plan');
    o.push(
      [
        `- ${box(r.plan)} Release plan & change request approved`,
        `- ${box(r.pipeline)} CI/CD pipeline and IaC dry-run green`,
        `- ${box(r.staging)} Deployed to staging`,
        `- ${box(r.smoke)} Playwright regression on staging: ${run.tests.length} / ${run.tests.length} passed`,
        `- ${box(r.gonogo)} Gate G4 go/no-go approved`,
        `- ${box(r.prod)} Production rollout — canary 10 % → 100 %`,
      ].join('\n'),
    );
  }

  if (has('operate')) {
    o.push('## 12. Operate & Retrospective');
    o.push(
      [
        '- SLOs monitored: availability, p95 latency, error budget',
        '- Stakeholder feedback collected and triaged into the next backlog',
        '- **What worked:** tests written first exposed the defect before release',
        '- **Improve:** keep the data-testid contract versioned alongside the API',
      ].join('\n'),
    );
  }

  if (run.artifacts.length) {
    o.push('## 13. Artifact Register');
    o.push(table(['ID', 'Artifact', 'Owner', 'Phase'], run.artifacts.map((a) => [a.id, a.name, AGENT_BY_ID[a.owner].name, a.phase])));
  }

  o.push('## 14. Change Log');
  o.push(table(['Ver', 'Sim time', 'By', 'Change'], c.changelog.map((x) => [`v0.${x.v}`, mmss(x.t), x.by, x.what]).reverse().slice(0, 40)));
  return o.join('\n\n') + '\n';
}

/* ---------------- Gherkin ---------------- */
export function buildFeature(run, upTo = 99) {
  const L = [`# Generated by Enterprise Agent Office · ${run.id}`, `# Request: ${run.title}`, ''];
  for (const s of run.stories.filter((x) => x.iter <= upTo)) {
    L.push(`@iteration-${s.iter} @${s.id}`, `Feature: ${s.id} ${s.title}`, `  As ${/^[aeiou]/i.test(s.role) ? 'an' : 'a'} ${s.role.toLowerCase()}`, '');
    for (const a of s.acs) {
      L.push(`  @${a.id} @${a.tc}`, `  Scenario: ${a.t}`, `    Given ${a.given}`, `    When ${a.when}`, `    Then ${a.then}`, '');
    }
  }
  return L.join('\n');
}

/* ---------------- Playwright spec ---------------- */
const J = (v) => JSON.stringify(v);

export function buildSpec(run, upTo = 99) {
  const L = [];
  L.push('// @ts-check');
  L.push(`// Generated by Enterprise Agent Office · ${run.id} · ${run.title}`);
  L.push('// TDD contract: authored BEFORE implementation, so the first run MUST be RED.');
  L.push('// Run one iteration at a time:  npx playwright test --grep @iteration-1');
  L.push("import { test, expect } from '@playwright/test';");
  L.push('');
  L.push('/** Logs in through the shared data-testid contract (login-user / login-password / login-submit). */');
  L.push('async function login(page, user) {');
  L.push("  await page.goto('/login');");
  L.push("  await page.getByTestId('login-user').fill(user);");
  L.push("  await page.getByTestId('login-password').fill(process.env.E2E_PASSWORD ?? 'changeme');");
  L.push("  await page.getByTestId('login-submit').click();");
  L.push("  await expect(page.getByTestId('app-shell')).toBeVisible();");
  L.push('}');
  L.push('');
  for (const s of run.stories.filter((x) => x.iter <= upTo)) {
    L.push(`test.describe(${J(`${s.id} ${s.title}`)}, () => {`);
    for (const a of s.acs) {
      const f = a.flow;
      L.push(`  test(${J(`${a.tc} ${a.id} ${a.t}`)}, { tag: [${J('@iteration-' + s.iter)}, ${J('@' + s.id)}] }, async ({ page }) => {`);
      L.push(`    // Given ${a.given}`);
      L.push(`    await login(page, ${J(f.role)});`);
      L.push(`    await page.goto(${J(f.open)});`);
      L.push(`    // When ${a.when}`);
      for (const [id, val] of f.fill) L.push(`    await page.getByTestId(${J('field-' + id)}).fill(${J(val)});`);
      if (f.act) L.push(`    await page.getByTestId(${J('action-' + f.act)}).click();`);
      L.push(`    // Then ${a.then}`);
      if (f.expect.kind === 'text') L.push(`    await expect(page.getByTestId(${J(f.expect.id)})).toContainText(${J(f.expect.value)});`);
      else L.push(`    await expect(page.getByTestId(${J(f.expect.id)})).toBeVisible();`);
      L.push('  });');
    }
    L.push('});', '');
  }
  return L.join('\n');
}

export function buildConfig() {
  return `import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.js',
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:3000',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
`;
}

/* ---------------- store-only ZIP ---------------- */
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (b) => {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

export function makeZip(files) {
  const enc = new TextEncoder();
  const parts = [];
  const central = [];
  let off = 0;
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = enc.encode(f.name);
    const data = enc.encode(f.data);
    const crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
    lh.setUint16(8, 0, true); lh.setUint16(10, time, true); lh.setUint16(12, date, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true); ch.setUint16(12, time, true); ch.setUint16(14, date, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, off, true);
    central.push(new Uint8Array(ch.buffer), name);
    off += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let p = 0;
  for (const a of all) { out.set(a, p); p += a.length; }
  return out;
}
