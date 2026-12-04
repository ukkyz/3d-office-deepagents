// Engine-level tests: pure logic, no browser. These prove the harness itself follows TDD.
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from '../lib/office/sim/engine.js';
import { AGENTS, AGENT_BY_ID } from '../lib/office/sim/org.js';
import { makeZip } from '../lib/office/sim/playbook.js';

const REQ = { type: 'new', title: 'e-Faktur PPN tax invoice module with approval workflow', details: 'Indonesian ERP, monthly tax report', iterations: 2, seed: 'T-1', inject: true };

function runToEnd(req = REQ) {
  const e = new Engine({ today: '2026-01-01' });
  const seen = [];
  e.on('tests', (tests) => seen.push(tests.map((t) => ({ id: t.id, status: t.status, iter: t.iter }))));
  e.start(req);
  e.fastForward();
  return { e, seen };
}

test.describe('organisation hierarchy', () => {
  test('single root, acyclic, tiers strictly increase down the chain', () => {
    const roots = AGENTS.filter((a) => !a.boss);
    expect(roots.map((a) => a.id)).toEqual(['aria']);
    for (const a of AGENTS) {
      let n = a, hops = 0;
      while (n.boss) {
        expect(AGENT_BY_ID[n.boss].tier).toBeLessThan(n.tier);
        n = AGENT_BY_ID[n.boss];
        expect(++hops).toBeLessThan(5);
      }
      expect(n.id).toBe('aria');
    }
    expect(AGENTS).toHaveLength(20);
  });

  test('every agent has a unique desk', () => {
    const keys = AGENTS.map((a) => a.home.desk.join(','));
    expect(new Set(keys).size).toBe(AGENTS.length);
  });
});

test.describe('SDLC run', () => {
  test('completes: all gates passed in order, all tests green, agents back at desks', () => {
    const { e } = runToEnd();
    expect(e.status).toBe('complete');
    expect(e.version).toBe('v1.0');
    expect(e.gates.map((g) => g.id)).toEqual(['G1', 'G2', 'G3.1', 'G3.2', 'G4']);
    expect(e.gates.every((g) => g.result === 'passed')).toBe(true);
    expect(e.run.tests.every((t) => t.status === 'green')).toBe(true);
    expect(e.run.defects.every((d) => d.status === 'fixed')).toBe(true);
    for (const a of e.agents) {
      expect(a.path.length).toBe(0);
      expect(a.room).toBe(a.def.zone);
      expect(a.state).toBe('idle');
    }
  });

  test('TDD invariant: every test is RED before it is ever GREEN', () => {
    const { seen } = runToEnd();
    const history = {};
    for (const snap of seen) for (const t of snap) (history[t.id] ??= []).push(t.status);
    for (const [id, h] of Object.entries(history)) {
      const compact = h.filter((s, i) => s !== h[i - 1]);
      const firstNonPlanned = compact.find((s) => s !== 'planned');
      expect(firstNonPlanned, `${id} first state`).toBe('red');
      expect(compact.indexOf('red'), `${id} red before green`).toBeLessThan(compact.indexOf('green'));
    }
  });

  test('TDD invariant: RED baseline is logged before implementation starts, each iteration', () => {
    const { e } = runToEnd();
    for (const it of e.run.iterations) {
      const red = e.logs.findIndex((l) => l.msg.includes(`iteration ${it.n} baseline`));
      const firstBuild = e.logs.findIndex((l) => l.phase === 'build' && l.iter === it.n && l.kind === 'task');
      expect(red).toBeGreaterThan(-1);
      expect(firstBuild).toBeGreaterThan(red);
    }
  });

  test('defect injection: a test fails, is triaged, fixed and re-run green', () => {
    const { e, seen } = runToEnd();
    expect(seen.flat().some((t) => t.status === 'failed')).toBe(true);
    expect(e.run.defects.map((d) => d.id)).toEqual(['DEF-001', 'SEC-001']);
    const triage = e.logs.findIndex((l) => l.msg.startsWith('Triaging DEF-001'));
    const fix = e.logs.findIndex((l) => l.msg.startsWith('Fixing DEF-001'));
    const rerun = e.logs.findIndex((l) => l.msg.includes('iteration 1 re-run'));
    expect(triage).toBeGreaterThan(-1);
    expect(fix).toBeGreaterThan(triage);
    expect(rerun).toBeGreaterThan(fix);
  });

  test('without injection there is no rework and nothing ever fails', () => {
    const { e, seen } = runToEnd({ ...REQ, inject: false });
    expect(seen.flat().some((t) => t.status === 'failed')).toBe(false);
    expect(e.run.defects).toHaveLength(0);
    expect(e.status).toBe('complete');
  });

  test('iteration count is honoured and the playbook iterates', () => {
    for (const n of [1, 2, 3]) {
      const { e } = runToEnd({ ...REQ, iterations: n, details: REQ.details + ' inventory payroll report integration' });
      expect(e.run.iterations).toHaveLength(n);
      expect(e.gates.filter((g) => g.id.startsWith('G3.'))).toHaveLength(n);
      expect(e.markdown).toContain(`### Iteration ${n} — done`);
    }
  });

  test('deterministic: same seed + request => identical playbook, log and ids', () => {
    const a = runToEnd().e, b = runToEnd().e;
    expect(b.markdown).toBe(a.markdown);
    expect(b.logs.map((l) => l.msg)).toEqual(a.logs.map((l) => l.msg));
    const c = runToEnd({ ...REQ, seed: 'OTHER' }).e;
    expect(c.run.id).not.toBe(a.run.id);
  });

  test('enhancement adds regression + migration stories; new app adds configuration story', () => {
    const enh = runToEnd({ ...REQ, type: 'enhancement' }).e;
    const titles = enh.run.stories.map((s) => s.title);
    expect(titles).toContain('Regression safety for existing flows');
    expect(titles).toContain('Backward-compatible data migration');
    const neu = runToEnd().e;
    expect(neu.run.stories.map((s) => s.title)).toContain('Master data & configuration');
  });

  test('every acceptance criterion maps to exactly one test', () => {
    const { e } = runToEnd();
    const acs = e.run.stories.flatMap((s) => s.acs.map((a) => a.id));
    expect(e.run.tests.map((t) => t.ac).sort()).toEqual([...acs].sort());
    expect(new Set(e.run.tests.map((t) => t.id)).size).toBe(e.run.tests.length);
  });

  test('empty title is rejected and nothing starts', () => {
    const e = new Engine();
    expect(e.start({ title: '   ' })).toBe(false);
    expect(e.status).toBe('idle');
  });

  test('agents walk through doors: a gate meeting moves attendees into the war room', () => {
    const e = new Engine();
    e.start(REQ);
    let sawWar = false;
    for (let i = 0; i < 6000 && e.status === 'running'; i++) {
      e.step(0.1);
      if (e.stage?.gate && e.stage.mode === 'working') {
        sawWar = true;
        for (const t of e.stage.tasks) expect(e.agentMap[t.a].room).toBe('war');
        break;
      }
    }
    expect(sawWar).toBe(true);
  });
});

test.describe('generated Playwright scenario', () => {
  test('spec and config are syntactically valid JavaScript and tagged per iteration', () => {
    const { e } = runToEnd();
    const sc = e.scenario();
    const dir = mkdtempSync(join(tmpdir(), 'gen-'));
    writeFileSync(join(dir, 'gen.spec.mjs'), sc.spec);
    writeFileSync(join(dir, 'playwright.config.mjs'), sc.config);
    execFileSync(process.execPath, ['--check', join(dir, 'gen.spec.mjs')]);
    execFileSync(process.execPath, ['--check', join(dir, 'playwright.config.mjs')]);
    for (const t of e.run.tests) expect(sc.spec).toContain(t.id);
    expect(sc.spec).toContain('@iteration-1');
    expect(sc.spec).toContain('@iteration-2');
    expect(sc.spec).toMatch(/Given .*\n\s+await login/);
    expect(sc.feature).toContain('Feature: US-01');
    expect(sc.feature).toContain('Scenario:');
  });

  test('spec grows iteration by iteration (tests are authored before their implementation)', () => {
    const e = new Engine();
    e.start(REQ);
    const sizes = [];
    e.on('scenario', () => sizes.push((e.scenario().spec.match(/\btest\(/g) || []).length));
    e.fastForward();
    expect(sizes).toHaveLength(2);
    expect(sizes[1]).toBeGreaterThan(sizes[0]);
    expect(sizes[1]).toBe(e.run.tests.length);
  });
});

test.describe('bundle export', () => {
  test('zip has a valid structure (and passes unzip -t when available)', () => {
    const files = [{ name: 'a/playbook.md', data: '# hi ü' }, { name: 'a/x.spec.js', data: 'console.log(1)' }];
    const zip = makeZip(files);
    const dv = new DataView(zip.buffer);
    expect(dv.getUint32(0, true)).toBe(0x04034b50);
    expect(dv.getUint16(zip.length - 22 + 10, true)).toBe(2);
    const dir = mkdtempSync(join(tmpdir(), 'zip-'));
    writeFileSync(join(dir, 't.zip'), zip);
    try { execFileSync('unzip', ['-tq', join(dir, 't.zip')]); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  });
});
