// Browser tests: the 3D office, the command-center UI and the engine working together.
import { test, expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function open(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto('/');
  await page.waitForSelector('body[data-ready="1"]');
  return errors;
}
const snap = (page) => page.evaluate(() => window.__sim.snapshot());

test('boots with a 3D office, 20 agents and no console errors', async ({ page }) => {
  const errors = await open(page);
  await expect(page.getByTestId('scene-canvas')).toBeVisible();
  await expect(page.getByTestId('no-webgl')).toBeHidden();
  await expect(page.locator('[data-testid^="agent-tag-"]')).toHaveCount(20);
  await expect(page.getByTestId('org-aria')).toBeAttached();
  await page.waitForTimeout(500);
  expect(errors).toEqual([]);
});

test('rejects an empty request, then runs a full SDLC from the UI', async ({ page }) => {
  const errors = await open(page);
  await page.getByTestId('submit-request').click();
  await expect(page.getByTestId('toast')).toContainText('title');
  expect((await snap(page)).status).toBe('idle');

  await page.evaluate(() => {
    window.__seen = new Set();
    window.__sim.engine.on('tests', (t) => t.forEach((x) => window.__seen.add(x.status)));
  });
  await page.getByTestId('example-0').click();
  await page.getByTestId('speed-16').click();
  await page.getByTestId('submit-request').click();

  await expect(page.locator('body')).toHaveAttribute('data-status', 'running');
  await expect(page.getByTestId('submit-request')).toBeDisabled();
  await expect(page.getByTestId('phase-requirements')).toHaveClass(/active|done/, { timeout: 30_000 });

  // pause freezes the simulation clock
  await page.getByTestId('btn-pause').click();
  const c1 = (await snap(page)).clock;
  await page.waitForTimeout(600);
  expect((await snap(page)).clock).toBe(c1);
  await page.getByTestId('btn-pause').click();

  await page.getByTestId('btn-ff').click();
  await expect(page.locator('body')).toHaveAttribute('data-status', 'complete');

  const s = await snap(page);
  expect(s.version).toBe('v1.0');
  expect(s.gates.map((g) => g.id)).toEqual(['G1', 'G2', 'G3.1', 'G3.2', 'G4']);
  expect(s.gates.every((g) => g.result === 'passed')).toBe(true);
  expect(await page.evaluate(() => [...window.__seen])).toEqual(expect.arrayContaining(['red', 'failed', 'green']));
  expect(s.packets).toBeGreaterThan(10); // delegation / report packets were animated

  await expect(page.getByTestId('playbook-version')).toHaveText('v1.0');
  const pb = page.getByTestId('playbook-content');
  for (const h of ['1. Charter', '3. Requirements Baseline', '4. Architecture & Design', '6. Iteration Log', '7. Test Traceability (live)', '8. Gate Register', '11. Release Plan', '12. Operate & Retrospective']) {
    await expect(pb).toContainText(h);
  }

  await page.getByTestId('tab-tests').click();
  const total = s.tests.length;
  await expect(page.getByTestId('count-green')).toHaveText(String(total));
  await expect(page.getByTestId('count-red')).toHaveText('0');
  await expect(page.getByTestId('count-failed')).toHaveText('0');
  await expect(page.locator('[data-testid^="test-row-"]')).toHaveCount(total);

  await page.getByTestId('tab-log').click();
  expect(await page.getByTestId('log-entry').count()).toBeGreaterThan(80);
  expect(errors).toEqual([]);
});

test('3D scene mirrors the engine and clicking an agent selects it', async ({ page }) => {
  await open(page);
  await page.getByTestId('example-1').click();
  await page.getByTestId('speed-16').click();
  await page.getByTestId('submit-request').click();
  // freeze the simulation the instant a gate meeting is in session (avoids racing the clock)
  await page.waitForFunction(() => {
    const e = window.__sim.engine;
    if (e.stage?.gate && e.stage.mode === 'working') { e.pause(true); return true; }
    return false;
  }, null, { timeout: 60_000 });
  await page.waitForTimeout(400);

  const sync = await page.evaluate(() => {
    const { engine, view } = window.__sim;
    return engine.agents.map((a) => {
      const [x, z] = view.agentWorld(a.id);
      return { id: a.id, d: Math.hypot(x - a.pos[0], z - a.pos[1]), room: a.room };
    });
  });
  for (const s of sync) expect(s.d, s.id).toBeLessThan(0.01);
  const attendees = await page.evaluate(() => window.__sim.engine.stage.tasks.map((t) => window.__sim.engine.agentMap[t.a].room));
  expect(new Set(attendees)).toEqual(new Set(['war']));

  await page.getByTestId('cam-war').click();
  await page.waitForTimeout(1600);
  // Click an agent's 3D body. Hide the CSS2D name-tag overlay first: in a
  // crowded gate meeting neighbouring tags can cover every attendee's centre,
  // which tests the labels rather than the canvas picking this spec is for.
  await page.evaluate(() => { window.__sim.view.labels.domElement.style.visibility = 'hidden'; });
  const pt = await page.evaluate(() => {
    const { view, engine } = window.__sim;
    const r = view.renderer.domElement.getBoundingClientRect();
    for (const t of engine.stage.tasks) {
      const g = view.agentViews[t.a].grp;
      const v = g.position.clone();
      v.y = 1.0;
      v.project(view.camera);
      if (Math.abs(v.x) > 0.9 || Math.abs(v.y) > 0.9) continue;
      view.ray.setFromCamera({ x: v.x, y: v.y }, view.camera);
      const hit = view.ray.intersectObjects(Object.values(view.agentViews).map((a) => a.grp), true).find((h) => h.object.userData.agentId);
      const px = r.left + ((v.x + 1) / 2) * r.width, py = r.top + ((1 - v.y) / 2) * r.height;
      const top = document.elementFromPoint(px, py);
      if (top !== view.renderer.domElement) continue;
      if (hit && hit.object.userData.agentId === t.a) return { id: t.a, x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height };
    }
    return null;
  });
  expect(pt, 'an unobstructed attendee exists').not.toBeNull();
  await page.mouse.click(pt.x, pt.y);
  const name = await page.evaluate((id) => id, pt.id);
  await expect(page.getByTestId('card-name')).toHaveText(new RegExp('^' + name, 'i'));
  await expect(page.getByTestId('card-state')).toHaveText('meeting');
});

test('scenario tab shows the generated Playwright spec; bundle zip downloads and is valid', async ({ page }) => {
  await open(page);
  await page.getByTestId('type-enhancement').click();
  await page.getByTestId('req-title').fill('Payroll BPJS upgrade');
  await page.getByTestId('req-details').fill('payroll with approval and report');
  await page.getByTestId('req-seed').fill('Z9');
  await page.getByTestId('submit-request').click();
  await page.getByTestId('btn-ff').click();
  await expect(page.locator('body')).toHaveAttribute('data-status', 'complete');

  await page.getByTestId('tab-scenario').click();
  const code = page.getByTestId('scenario-code');
  await expect(code).toContainText("import { test, expect } from '@playwright/test'");
  await expect(code).toContainText('@iteration-1');
  await page.getByTestId('sc-feature').click();
  await expect(code).toContainText('Feature: US-01');
  await expect(code).toContainText('Regression safety for existing flows');

  await page.getByTestId('tab-playbook').click();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('dl-zip').click()]);
  expect(dl.suggestedFilename()).toBe('payroll-bpjs-upgrade-delivery-bundle.zip');
  const dir = mkdtempSync(join(tmpdir(), 'dl-'));
  const file = join(dir, 'b.zip');
  await dl.saveAs(file);
  const buf = readFileSync(file);
  expect(buf.readUInt32LE(0)).toBe(0x04034b50);
  expect(buf.readUInt16LE(buf.length - 22 + 10)).toBe(5);
  try {
    const out = execFileSync('unzip', ['-l', file]).toString();
    for (const n of ['playbook.md', 'scenario.feature', '.spec.js', 'playwright.config.js', 'run-trace.json']) expect(out).toContain(n);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
});

test('org tab lists the hierarchy and a screenshot of the finished office is captured', async ({ page }, info) => {
  await open(page);
  await page.getByTestId('tab-org').click();
  await expect(page.locator('[data-testid^="org-"]').filter({ hasText: /./ })).toHaveCount(21); // tree + 20 agents
  await page.getByTestId('org-eka').click();
  await expect(page.getByTestId('card-name')).toHaveText('Eka');
  await page.getByTestId('cam-war').click();
  await page.waitForTimeout(1500);
  await page.screenshot({ path: info.outputPath('war-room.png') });
});
