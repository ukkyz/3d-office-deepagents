// Enterprise hierarchy + office floor plan (pure data, no THREE).
// Door 'n' = door on the -z edge of the room, 's' = door on the +z edge.

export const ZSIZE = [14, 9];

export const ZONES = {
  product: { id: 'product', name: 'Product Studio', c: [-16, -11], door: 's', color: 0x3b82c4 },
  exec: { id: 'exec', name: 'Executive Suite', c: [0, -11], door: 's', color: 0xd9a53a },
  arch: { id: 'arch', name: 'Architecture Studio', c: [16, -11], door: 's', color: 0x8b6cf0 },
  eng: { id: 'eng', name: 'Engineering Bay', c: [-16, 0], door: 'n', color: 0x2fa886 },
  war: { id: 'war', name: 'War Room · Playbook Hall', c: [0, 0], door: 'n', color: 0xe0673f },
  qa: { id: 'qa', name: 'QA & Automation Lab', c: [16, 0], door: 'n', color: 0x24b3d1 },
  sec: { id: 'sec', name: 'Security & Compliance', c: [-16, 11], door: 'n', color: 0xd04a72 },
  ops: { id: 'ops', name: 'DevOps & Release', c: [0, 11], door: 'n', color: 0x7fb23a },
  lobby: { id: 'lobby', name: 'Service Desk', c: [16, 11], door: 'n', color: 0x8d97a8 },
};

export const TIERS = {
  0: 'Executive orchestration',
  1: 'Leads & governance',
  2: 'Specialist agents',
};

// Order inside a zone = desk order (lead first).
const RAW = [
  // Tier 0
  { id: 'aria', name: 'Aria', role: 'Chief Orchestrator', tier: 0, zone: 'exec', boss: null,
    duty: 'Owns the request end to end, chairs every gate, decides go/no-go.' },
  // Tier 1 – governance
  { id: 'pandu', name: 'Pandu', role: 'Playbook Keeper (PMO)', tier: 1, zone: 'exec', boss: 'aria',
    duty: 'Maintains the living playbook, gate register, RACI and change log.' },
  // Tier 1 – leads
  { id: 'bima', name: 'Bima', role: 'Product Lead', tier: 1, zone: 'product', boss: 'aria',
    duty: 'Requirements baseline, backlog priority, acceptance sign-off.' },
  { id: 'arka', name: 'Arka', role: 'Chief Architect', tier: 1, zone: 'arch', boss: 'aria',
    duty: 'Solution architecture, ADRs, NFRs, integration strategy.' },
  { id: 'eka', name: 'Eka', role: 'Engineering Lead', tier: 1, zone: 'eng', boss: 'aria',
    duty: 'Work slicing, code review, refactoring discipline.' },
  { id: 'qori', name: 'Qori', role: 'QA Lead', tier: 1, zone: 'qa', boss: 'aria',
    duty: 'Test strategy, TDD enforcement (RED before GREEN), defect triage.' },
  { id: 'sekar', name: 'Sekar', role: 'Security & Compliance Lead', tier: 1, zone: 'sec', boss: 'aria',
    duty: 'Threat model, data-protection and regulatory review.' },
  { id: 'dewa', name: 'Dewa', role: 'DevOps & Release Lead', tier: 1, zone: 'ops', boss: 'aria',
    duty: 'Release plan, pipeline, environments, rollout strategy.' },
  // Tier 2
  { id: 'ayu', name: 'Ayu', role: 'Business Analyst', tier: 2, zone: 'product', boss: 'bima',
    duty: 'User stories and Given/When/Then acceptance criteria.' },
  { id: 'citra', name: 'Citra', role: 'Process & UX Analyst', tier: 2, zone: 'product', boss: 'bima',
    duty: 'Process maps, screen flows, role matrices.' },
  { id: 'rangga', name: 'Rangga', role: 'Solution Architect', tier: 2, zone: 'arch', boss: 'arka',
    duty: 'Component design and API contracts.' },
  { id: 'mawar', name: 'Mawar', role: 'Data Architect', tier: 2, zone: 'arch', boss: 'arka',
    duty: 'Data model and expand/contract migrations.' },
  { id: 'joko', name: 'Joko', role: 'ERP Backend Developer', tier: 2, zone: 'eng', boss: 'eka',
    duty: 'Domain services, business rules, persistence.' },
  { id: 'lestari', name: 'Lestari', role: 'Frontend Developer', tier: 2, zone: 'eng', boss: 'eka',
    duty: 'UI modules and the data-testid contract.' },
  { id: 'wahyu', name: 'Wahyu', role: 'Integration Developer', tier: 2, zone: 'eng', boss: 'eka',
    duty: 'Adapters, events and third-party / ERP-core integration.' },
  { id: 'tari', name: 'Tari', role: 'Test Designer', tier: 2, zone: 'qa', boss: 'qori',
    duty: 'Gherkin scenarios, exploratory testing.' },
  { id: 'fajar', name: 'Fajar', role: 'Playwright Automation Engineer', tier: 2, zone: 'qa', boss: 'qori',
    duty: 'Authors and runs the Playwright suites.' },
  { id: 'rama', name: 'Rama', role: 'AppSec Reviewer', tier: 2, zone: 'sec', boss: 'sekar',
    duty: 'SAST/DAST, dependency scanning, fix verification.' },
  { id: 'putra', name: 'Putra', role: 'DevOps Engineer', tier: 2, zone: 'ops', boss: 'dewa',
    duty: 'CI/CD, infrastructure as code, deployments.' },
  { id: 'nina', name: 'Nina', role: 'Site Reliability Engineer', tier: 2, zone: 'ops', boss: 'dewa',
    duty: 'Observability, SLOs, rollout monitoring.' },
];

export function homeSlot(def) {
  const z = ZONES[def.zone];
  const mates = RAW.filter((a) => a.zone === def.zone);
  const n = mates.length;
  const idx = mates.indexOf(def);
  const x = z.c[0] + (idx - (n - 1) / 2) * 3.4;
  const north = z.door === 'n'; // desks sit against the far wall
  return {
    room: def.zone,
    pos: [x, z.c[1] + (north ? 1.9 : -1.9)],
    desk: [x, z.c[1] + (north ? 2.8 : -2.8)],
    facing: north ? 0 : Math.PI,
    seated: true,
  };
}

// Immutable snapshot of the shipped layout/roster. The editor can change the live
// ZONES/AGENTS below, but reset and server-side defaults always come from here.
export const DEFAULT_OFFICE = {
  zones: Object.fromEntries(
    Object.values(ZONES).map((z) => [z.id, { id: z.id, name: z.name, c: [z.c[0], z.c[1]], door: z.door, color: z.color }]),
  ),
  agents: Object.fromEntries(
    RAW.map((a) => [a.id, { id: a.id, name: a.name, role: a.role, tier: a.tier, zone: a.zone, boss: a.boss, duty: a.duty }]),
  ),
};

export const AGENTS = RAW.map((a) => ({ ...a, home: homeSlot(a) }));
export const AGENT_BY_ID = Object.fromEntries(AGENTS.map((a) => [a.id, a]));

export const WAR_SEATS = 10;
export const WAR_RADIUS = 2.75;
export function warSeat(i) {
  const [cx, cz] = ZONES.war.c;
  const ang = (Math.PI * 2 * (i % WAR_SEATS)) / WAR_SEATS + Math.PI / WAR_SEATS;
  const px = cx + Math.cos(ang) * WAR_RADIUS;
  const pz = cz + Math.sin(ang) * WAR_RADIUS;
  return { room: 'war', pos: [px, pz], facing: Math.atan2(cx - px, cz - pz), seated: true };
}

export function lobbySlot() {
  const [cx, cz] = ZONES.lobby.c;
  return { room: 'lobby', pos: [cx, cz + 1.9], facing: 0, seated: false };
}

export function directReports(id) {
  return AGENTS.filter((a) => a.boss === id).map((a) => a.id);
}

// Applies a saved office document (from /api/office) before the scene is built.
// Unknown ids are ignored so a stale document can never break the simulation.
export function applyOfficeConfig(config) {
  if (!config || typeof config !== 'object') return;
  let dirty = false;
  if (config.zones && typeof config.zones === 'object') {
    for (const [id, patch] of Object.entries(config.zones)) {
      const zone = ZONES[id];
      if (!zone || !patch || typeof patch !== 'object') continue;
      if (typeof patch.name === 'string' && zone.name !== patch.name) { zone.name = patch.name; dirty = true; }
      if (Array.isArray(patch.c) && patch.c.length === 2) {
        const c = [Number(patch.c[0]), Number(patch.c[1])];
        if (Number.isFinite(c[0]) && Number.isFinite(c[1]) && (zone.c[0] !== c[0] || zone.c[1] !== c[1])) {
          zone.c = c;
          dirty = true;
        }
      }
      if ((patch.door === 'n' || patch.door === 's') && zone.door !== patch.door) { zone.door = patch.door; dirty = true; }
      if (Number.isFinite(patch.color) && zone.color !== patch.color) { zone.color = patch.color; dirty = true; }
    }
  }
  if (config.agents && typeof config.agents === 'object') {
    const ids = new Set(RAW.map((a) => a.id));
    for (const def of RAW) {
      const patch = config.agents[def.id];
      if (!patch || typeof patch !== 'object') continue;
      for (const key of ['name', 'role', 'duty']) {
        if (typeof patch[key] === 'string' && def[key] !== patch[key]) { def[key] = patch[key]; dirty = true; }
      }
      if (typeof patch.zone === 'string' && ZONES[patch.zone] && def.zone !== patch.zone) {
        def.zone = patch.zone;
        dirty = true;
      }
      if ((patch.boss === null || (typeof patch.boss === 'string' && ids.has(patch.boss))) && def.boss !== patch.boss) {
        def.boss = patch.boss;
        dirty = true;
      }
      if (Number.isInteger(patch.tier) && patch.tier >= 0 && patch.tier <= 2 && def.tier !== patch.tier) {
        def.tier = patch.tier;
        dirty = true;
      }
    }
  }
  if (dirty) {
    const next = RAW.map((a) => ({ ...a, home: homeSlot(a) }));
    AGENTS.splice(0, AGENTS.length, ...next);
    for (const key of Object.keys(AGENT_BY_ID)) delete AGENT_BY_ID[key];
    Object.assign(AGENT_BY_ID, Object.fromEntries(AGENTS.map((a) => [a.id, a])));
  }
}
