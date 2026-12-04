import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { AGENTS, ZONES, ZSIZE, WAR_SEATS, WAR_RADIUS, warSeat } from '../sim/org.js';
import { hashStr } from '../sim/rng.js';

const hex = (n) => '#' + n.toString(16).padStart(6, '0');
const STATE_COLOR = { idle: 0x7b8aa5, walking: 0x4cc9f0, working: 0xffb454, meeting: 0xb28dff };
const TIER_COLOR = { 0: 0xffc857, 1: 0x4cc9f0, 2: 0x7b8aa5 };
const SKIN = [0xf1c9a5, 0xd9a47a, 0xb97e55, 0x8d5a3b, 0xe8b894];
const HAIR = [0x1a1410, 0x2b1d14, 0x3b2a1e, 0x0e0e12];

function checker(c1, c2, n = 8) {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 128;
  const g = cv.getContext('2d');
  const s = 128 / n;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) { g.fillStyle = (x + y) % 2 ? c1 : c2; g.fillRect(x * s, y * s, s, s); }
  const t = new THREE.CanvasTexture(cv);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function lerpAngle(a, b, k) {
  let d = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * k;
}

export class OfficeView {
  constructor(container, engine) {
    this.engine = engine;
    this.container = container;
    this.agentViews = {};
    this.packets = [];
    this.packetCount = 0;
    this.time = 0;
    this.showLines = true;
    this.showTags = false;
    this.auto = false;
    this.onSelect = () => {};
    this.tween = null;

    const w = container.clientWidth || 1000;
    const h = container.clientHeight || 700;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0a0f18);
    this.scene.fog = new THREE.Fog(0x0a0f18, 90, 190);

    this.camera = new THREE.PerspectiveCamera(42, w / h, 0.1, 400);
    this.camera.position.set(26, 56, 62);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.25;
    this.renderer.domElement.dataset.testid = 'scene-canvas';
    container.appendChild(this.renderer.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.setSize(w, h);
    Object.assign(this.labels.domElement.style, { position: 'absolute', top: '0', left: '0', pointerEvents: 'none' });
    container.appendChild(this.labels.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.maxPolarAngle = 1.38;
    this.controls.minDistance = 6;
    this.controls.maxDistance = 120;
    this.controls.target.set(0, 0, 2);

    this.buildLights();
    this.buildFloor();
    this.zoneGroups = {};
    for (const z of Object.values(ZONES)) this.buildRoom(z);
    this.buildWarRoom();
    this.buildLobby();
    this.buildDevOpsRacks();
    this.buildQAWall();
    for (const a of AGENTS) this.buildAgent(a);
    this.buildHierarchy();

    this.ray = new THREE.Raycaster();
    this.renderer.domElement.addEventListener('pointerdown', (e) => (this.down = [e.clientX, e.clientY]));
    this.renderer.domElement.addEventListener('pointerup', (e) => {
      if (!this.down || Math.hypot(e.clientX - this.down[0], e.clientY - this.down[1]) > 4) return;
      this.pick(e);
    });
    this.onResize = () => this.resize();
    window.addEventListener('resize', this.onResize);

    engine.on('packet', (p) => this.spawnPacket(p));
    engine.on('gate', () => this.updateHolo());
    engine.on('playbook', () => this.updateHolo());
    engine.on('phase', () => this.updateHolo());
    engine.on('run', () => this.updateHolo());
    engine.on('reset', () => { this.clearPackets(); this.updateHolo(); this.updateQAWall(); });
    engine.on('tests', () => this.updateQAWall());
    engine.on('iteration', () => this.updateHolo());
    this.updateHolo();
    this.updateQAWall();
    this.setTags(true);
    this.flyTo('overview', 0);
  }

  /** Releases browser resources; called when the Next.js route unmounts. */
  dispose() {
    window.removeEventListener('resize', this.onResize);
    this.controls?.dispose();
    this.renderer?.dispose();
    this.labels?.domElement?.remove();
    this.renderer?.domElement?.remove();
  }

  /* ------------------------------ scene building ------------------------------ */
  buildLights() {
    this.scene.add(new THREE.HemisphereLight(0x9db4ff, 0x1b2230, 0.8));
    const sun = new THREE.DirectionalLight(0xfff1dc, 1.5);
    sun.position.set(26, 55, 30);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -45, right: 45, top: 40, bottom: -40, near: 1, far: 140 });
    sun.shadow.bias = -0.0004;
    this.scene.add(sun);
    for (const z of Object.values(ZONES)) {
      const l = new THREE.PointLight(z.color, 18, 16, 1.6);
      l.position.set(z.c[0], 3.4, z.c[1]);
      this.scene.add(l);
    }
  }

  buildFloor() {
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.MeshStandardMaterial({ color: 0x0c121c, roughness: 1 }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.45;
    ground.receiveShadow = true;
    this.scene.add(ground);
    const slabTex = checker('#1b2538', '#1f2a3f', 24);
    slabTex.repeat.set(10, 8);
    const slab = new THREE.Mesh(new THREE.BoxGeometry(50, 0.4, 36), new THREE.MeshStandardMaterial({ map: slabTex, roughness: 0.85 }));
    slab.position.y = -0.2;
    slab.receiveShadow = true;
    this.scene.add(slab);
    // lane markers
    const lane = new THREE.MeshBasicMaterial({ color: 0x2f4468 });
    for (const z of [-5.5, 5.5]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(46, 0.02, 0.08), lane);
      m.position.set(0, 0.01, z);
      this.scene.add(m);
    }
    for (const x of [-8, 8]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.02, 32), lane);
      m.position.set(x, 0.01, 0);
      this.scene.add(m);
    }
  }

  tag(html, cls = '') {
    const d = document.createElement('div');
    d.className = cls;
    d.innerHTML = html;
    return new CSS2DObject(d);
  }

  buildRoom(z) {
    const g = new THREE.Group();
    g.position.set(z.c[0], 0, z.c[1]);
    this.scene.add(g);
    this.zoneGroups[z.id] = g;
    const [W, D] = ZSIZE;
    const tex = checker(hex(z.color).replace('#', '#') + '', '#000', 8);
    // use a muted tint rather than raw zone color
    const c = new THREE.Color(z.color).multiplyScalar(0.5);
    const c2 = new THREE.Color(z.color).multiplyScalar(0.4);
    const ft = checker('#' + c.getHexString(), '#' + c2.getHexString(), 14);
    ft.repeat.set(1.5, 1);
    tex.dispose();
    const floor = new THREE.Mesh(new THREE.BoxGeometry(W, 0.16, D), new THREE.MeshStandardMaterial({ map: ft, roughness: 0.7 }));
    floor.position.y = 0.04;
    floor.receiveShadow = true;
    g.add(floor);

    const glass = new THREE.MeshPhysicalMaterial({ color: z.color, transparent: true, opacity: 0.16, roughness: 0.1, metalness: 0, side: THREE.DoubleSide, depthWrite: false });
    const solid = new THREE.MeshStandardMaterial({ color: new THREE.Color(z.color).multiplyScalar(0.55), roughness: 0.6 });
    const glow = new THREE.MeshBasicMaterial({ color: z.color });
    const wall = (x, zz, len, alongX, tall) => {
      const h = tall ? 2.6 : 0.8;
      const m = new THREE.Mesh(new THREE.BoxGeometry(alongX ? len : 0.12, h, alongX ? 0.12 : len), tall ? glass : solid);
      m.position.set(x, h / 2, zz);
      m.castShadow = !tall;
      g.add(m);
      const t = new THREE.Mesh(new THREE.BoxGeometry(alongX ? len : 0.16, 0.06, alongX ? 0.16 : len), glow);
      t.position.set(x, h, zz);
      g.add(t);
    };
    const doorN = z.door === 'n';
    const gap = 3.4;
    const sideLen = (W - gap) / 2;
    // door wall (north = -z edge, south = +z edge); tall only on far/north sides
    const dz = doorN ? -D / 2 : D / 2;
    wall(-(gap / 2 + sideLen / 2), dz, sideLen, true, doorN);
    wall(gap / 2 + sideLen / 2, dz, sideLen, true, doorN);
    // solid wall opposite door
    wall(0, -dz, W, true, !doorN);
    // side walls
    wall(-W / 2, 0, D, false, true);
    wall(W / 2, 0, D, false, false);

    const sign = this.tag(`<span class="dot" style="background:${hex(z.color)}"></span>${z.name}`, 'room-tag');
    sign.position.set(0, 3.1, -D / 2 + 0.2);
    g.add(sign);

    // plants
    for (const sx of [-1, 1]) {
      const p = new THREE.Group();
      const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.17, 0.35, 10), new THREE.MeshStandardMaterial({ color: 0x4b3a2c }));
      pot.position.set(0, 0.3, 0);
      p.add(pot);
      const leaf = new THREE.Mesh(new THREE.IcosahedronGeometry(0.38, 0), new THREE.MeshStandardMaterial({ color: 0x2e8b57, roughness: 0.8, flatShading: true }));
      leaf.position.y = 0.75;
      leaf.castShadow = true;
      p.add(leaf);
      p.position.set(sx * (W / 2 - 0.6), 0, doorN ? -D / 2 + 0.6 : D / 2 - 0.6);
      g.add(p);
    }

    // desks for resident agents
    for (const a of AGENTS.filter((x) => x.zone === z.id)) this.buildDesk(a, g, z);
  }

  buildDesk(a, g, z) {
    const h = a.home;
    const d = new THREE.Group();
    d.position.set(h.desk[0] - z.c[0], 0, h.desk[1] - z.c[1]);
    d.rotation.y = h.facing; // local -z side is where the agent sits
    const wood = new THREE.MeshStandardMaterial({ color: 0x8a6a4c, roughness: 0.6 });
    const metal = new THREE.MeshStandardMaterial({ color: 0x2b3342, roughness: 0.5, metalness: 0.4 });
    const top = new THREE.Mesh(new THREE.BoxGeometry(2.3, 0.08, 1.0), wood);
    top.position.y = 0.76;
    top.castShadow = top.receiveShadow = true;
    d.add(top);
    for (const [x, zz] of [[-1.05, -0.4], [1.05, -0.4], [-1.05, 0.4], [1.05, 0.4]]) {
      const l = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.74, 0.07), metal);
      l.position.set(x, 0.37, zz);
      d.add(l);
    }
    const screenMat = new THREE.MeshStandardMaterial({ color: 0x0b1220, emissive: new THREE.Color(z.color), emissiveIntensity: 0.15 });
    const stand = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.28, 0.08), metal);
    stand.position.set(0, 0.94, 0.25);
    d.add(stand);
    const frame = new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.62, 0.05), metal);
    frame.position.set(0, 1.32, 0.28);
    d.add(frame);
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.96, 0.54), screenMat);
    screen.position.set(0, 1.32, 0.248);
    screen.rotation.y = Math.PI;
    d.add(screen);
    const kb = new THREE.Mesh(new THREE.BoxGeometry(0.6, 0.03, 0.2), metal);
    kb.position.set(0, 0.82, -0.18);
    d.add(kb);
    const chair = new THREE.Group();
    const seat = new THREE.Mesh(new THREE.CylinderGeometry(0.28, 0.28, 0.08, 14), new THREE.MeshStandardMaterial({ color: 0x1d2433 }));
    seat.position.y = 0.5;
    const back = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.55, 0.08), new THREE.MeshStandardMaterial({ color: 0x1d2433 }));
    back.position.set(0, 0.85, -0.3);
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 0.45, 8), metal);
    post.position.y = 0.25;
    chair.add(seat, back, post);
    chair.position.z = -1.0;
    chair.traverse((o) => (o.castShadow = true));
    d.add(chair);
    g.add(d);
    this.screens ??= {};
    this.screens[a.id] = screenMat;
  }

  buildWarRoom() {
    const g = this.zoneGroups.war;
    const mat = new THREE.MeshStandardMaterial({ color: 0x3a2a24, roughness: 0.4, metalness: 0.2 });
    const table = new THREE.Mesh(new THREE.CylinderGeometry(1.9, 1.9, 0.12, 40), mat);
    table.position.y = 0.78;
    table.castShadow = table.receiveShadow = true;
    g.add(table);
    const ped = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.7, 0.75, 20), mat);
    ped.position.y = 0.38;
    g.add(ped);
    this.gateRingMat = new THREE.MeshBasicMaterial({ color: 0xffb454 });
    const ring = new THREE.Mesh(new THREE.TorusGeometry(1.9, 0.05, 8, 64), this.gateRingMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.86;
    g.add(ring);
    for (let i = 0; i < WAR_SEATS; i++) {
      const s = warSeat(i);
      const c = new THREE.Group();
      const seat = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.26, 0.08, 12), new THREE.MeshStandardMaterial({ color: 0x1d2433 }));
      seat.position.y = 0.46;
      const back = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.5, 0.08), new THREE.MeshStandardMaterial({ color: 0x1d2433 }));
      back.position.set(0, 0.78, -0.26);
      c.add(seat, back);
      // chair sits slightly behind the agent (away from the table), facing the table
      c.rotation.y = s.facing;
      c.position.set(s.pos[0] - ZONES.war.c[0] - Math.sin(s.facing) * 0.35, 0, s.pos[1] - ZONES.war.c[1] - Math.cos(s.facing) * 0.35);
      g.add(c);
    }
    // hologram
    this.holo = new THREE.Group();
    this.holo.position.set(0, 2.4, 0);
    this.holoRings = [0, 1, 2].map((i) => {
      const r = new THREE.Mesh(new THREE.TorusGeometry(0.7 + i * 0.28, 0.02, 6, 48), new THREE.MeshBasicMaterial({ color: 0x4cc9f0, transparent: true, opacity: 0.7 }));
      r.rotation.x = Math.PI / 2 + i * 0.5;
      this.holo.add(r);
      return r;
    });
    this.holoCanvas = document.createElement('canvas');
    this.holoCanvas.width = 512;
    this.holoCanvas.height = 256;
    this.holoTex = new THREE.CanvasTexture(this.holoCanvas);
    this.holoTex.colorSpace = THREE.SRGBColorSpace;
    this.holoPanel = new THREE.Mesh(new THREE.PlaneGeometry(3.6, 1.8), new THREE.MeshBasicMaterial({ map: this.holoTex, transparent: true, side: THREE.DoubleSide, depthWrite: false }));
    this.holoPanel.position.y = 1.1;
    this.holo.add(this.holoPanel);
    g.add(this.holo);
    this.gateLabel = this.tag('', 'gate-tag');
    this.gateLabel.position.set(0, 4.2, 0);
    g.add(this.gateLabel);
  }

  buildLobby() {
    const g = this.zoneGroups.lobby;
    const m = new THREE.MeshStandardMaterial({ color: 0x3b4455, roughness: 0.5 });
    const desk = new THREE.Mesh(new THREE.BoxGeometry(4, 1, 1.2), m);
    desk.position.set(0, 0.55, 2.9);
    desk.castShadow = true;
    g.add(desk);
    this.reqCanvas = document.createElement('canvas');
    this.reqCanvas.width = 512;
    this.reqCanvas.height = 256;
    this.reqTex = new THREE.CanvasTexture(this.reqCanvas);
    this.reqTex.colorSpace = THREE.SRGBColorSpace;
    this.reqPanel = new THREE.Mesh(new THREE.PlaneGeometry(2.8, 1.4), new THREE.MeshBasicMaterial({ map: this.reqTex, transparent: true, side: THREE.DoubleSide }));
    this.reqPanel.position.set(0, 2.2, 2.9);
    g.add(this.reqPanel);
    this.reqPanel.rotation.y = Math.PI;
  }

  buildDevOpsRacks() {
    const g = this.zoneGroups.ops;
    this.leds = [];
    for (let i = 0; i < 3; i++) {
      const rack = new THREE.Mesh(new THREE.BoxGeometry(0.9, 2.1, 0.8), new THREE.MeshStandardMaterial({ color: 0x1b2230, metalness: 0.5, roughness: 0.4 }));
      rack.position.set(5.4, 1.05, -2.6 + i * 1.15);
      rack.castShadow = true;
      g.add(rack);
      const led = new THREE.MeshBasicMaterial({ color: 0x66ff99 });
      const strip = new THREE.Mesh(new THREE.BoxGeometry(0.04, 1.6, 0.5), led);
      strip.position.set(5.4 - 0.47, 1.05, -2.6 + i * 1.15);
      g.add(strip);
      this.leds.push(led);
    }
  }

  buildQAWall() {
    const g = this.zoneGroups.qa;
    this.qaCanvas = document.createElement('canvas');
    this.qaCanvas.width = 512;
    this.qaCanvas.height = 256;
    this.qaTex = new THREE.CanvasTexture(this.qaCanvas);
    this.qaTex.colorSpace = THREE.SRGBColorSpace;
    const p = new THREE.Mesh(new THREE.PlaneGeometry(4.4, 2.2), new THREE.MeshBasicMaterial({ map: this.qaTex }));
    p.position.set(5.6, 1.9, 3.5);
    p.rotation.y = -Math.PI / 2 - 0.55;
    g.add(p);
    p.position.set(-6.9, 1.7, -2.2);
    p.rotation.y = Math.PI / 2;
  }

  buildAgent(def) {
    const grp = new THREE.Group();
    const zc = ZONES[def.zone].color;
    const shirt = new THREE.MeshStandardMaterial({ color: new THREE.Color(zc).lerp(new THREE.Color(0xffffff), 0.12), roughness: 0.7 });
    const pants = new THREE.MeshStandardMaterial({ color: 0x232b3b, roughness: 0.8 });
    const hsh = hashStr(def.id);
    const skin = new THREE.MeshStandardMaterial({ color: SKIN[hsh % SKIN.length], roughness: 0.6 });
    const hair = new THREE.MeshStandardMaterial({ color: HAIR[(hsh >>> 3) % HAIR.length], roughness: 0.9 });
    const scale = def.tier === 0 ? 1.12 : 1;

    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.24, 0.42, 4, 12), shirt);
    torso.position.y = 0.95;
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.2, 18, 14), skin);
    head.position.y = 1.52;
    const cap = new THREE.Mesh(new THREE.SphereGeometry(0.215, 18, 10, 0, Math.PI * 2, 0, Math.PI * 0.55), hair);
    cap.position.y = 1.55;
    cap.rotation.x = -0.25;
    const eyeM = new THREE.MeshBasicMaterial({ color: 0x0b0b0b });
    for (const s of [-1, 1]) {
      const e = new THREE.Mesh(new THREE.SphereGeometry(0.025, 8, 6), eyeM);
      e.position.set(s * 0.07, 1.54, 0.18);
      grp.add(e);
    }
    const mkLimb = (w, len, mat, x, y) => {
      const pivot = new THREE.Group();
      pivot.position.set(x, y, 0);
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, len, w + 0.04), mat);
      m.position.y = -len / 2 + 0.03;
      pivot.add(m);
      return pivot;
    };
    const legL = mkLimb(0.17, 0.58, pants, -0.12, 0.58);
    const legR = mkLimb(0.17, 0.58, pants, 0.12, 0.58);
    const armL = mkLimb(0.12, 0.5, shirt, -0.33, 1.2);
    const armR = mkLimb(0.12, 0.5, shirt, 0.33, 1.2);
    grp.add(torso, head, cap, legL, legR, armL, armR);

    if (def.tier === 0) {
      const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.19, 0.12, 6), new THREE.MeshStandardMaterial({ color: 0xffc857, emissive: 0xffa700, emissiveIntensity: 0.5, metalness: 0.7, roughness: 0.3 }));
      crown.position.y = 1.8;
      grp.add(crown);
    } else if (def.tier === 1) {
      const band = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.018, 6, 20, Math.PI), new THREE.MeshStandardMaterial({ color: 0x4cc9f0, emissive: 0x1a8fb0, emissiveIntensity: 0.6 }));
      band.position.y = 1.55;
      band.rotation.z = 0;
      grp.add(band);
    }
    grp.traverse((o) => { if (o.isMesh) o.castShadow = true; });

    const ring = new THREE.Mesh(new THREE.RingGeometry(0.42, 0.5, 32), new THREE.MeshBasicMaterial({ color: TIER_COLOR[def.tier], transparent: true, opacity: 0.85, side: THREE.DoubleSide }));
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.02;
    grp.add(ring);

    const orbMat = new THREE.MeshBasicMaterial({ color: STATE_COLOR.idle });
    const orb = new THREE.Mesh(new THREE.SphereGeometry(0.07, 10, 8), orbMat);
    orb.position.y = 2.0;
    grp.add(orb);

    const hit = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 2.1, 8), new THREE.MeshBasicMaterial({ visible: false }));
    hit.position.y = 1;
    hit.userData.agentId = def.id;
    grp.add(hit);

    const label = this.tag(`<div class="an">${def.name}</div><div class="ar">${def.role}</div><div class="ab"></div>`, `atag t${def.tier}`);
    label.element.dataset.testid = `agent-tag-${def.id}`;
    label.element.addEventListener('click', () => this.onSelect(def.id));
    label.position.set(0, 2.45, 0);
    grp.add(label);

    grp.scale.setScalar(scale);
    this.scene.add(grp);
    this.agentViews[def.id] = { grp, legL, legR, armL, armR, torso, head, orbMat, ring, label, bubbleEl: label.element.querySelector('.ab'), lastBubble: '', phase: hsh % 7, tier: def.tier };
  }

  buildHierarchy() {
    const links = AGENTS.filter((a) => a.boss);
    this.linkPairs = links.map((a) => [a.id, a.boss]);
    const pos = new Float32Array(links.length * 6);
    const col = new Float32Array(links.length * 6);
    links.forEach((a, i) => {
      const c = new THREE.Color(a.tier === 1 ? 0xffc857 : 0x4cc9f0);
      for (let k = 0; k < 2; k++) col.set([c.r, c.g, c.b], i * 6 + k * 3);
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    this.lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.32 }));
    this.lines.frustumCulled = false;
    this.scene.add(this.lines);
  }

  /* ------------------------------ canvases ------------------------------ */
  updateHolo() {
    const e = this.engine;
    const g = this.holoCanvas.getContext('2d');
    g.clearRect(0, 0, 512, 256);
    g.fillStyle = 'rgba(8,16,30,0.72)';
    g.strokeStyle = '#4cc9f0';
    g.lineWidth = 3;
    g.beginPath(); g.roundRect(6, 6, 500, 244, 18); g.fill(); g.stroke();
    g.fillStyle = '#ffb454';
    g.font = 'bold 34px ui-monospace, monospace';
    g.fillText(`PLAYBOOK ${e.version}`, 28, 56);
    g.fillStyle = '#cfe8ff';
    g.font = '24px ui-monospace, monospace';
    g.fillText(e.run ? e.run.id : 'AWAITING REQUEST', 28, 94);
    g.fillText(`PHASE  ${(e.phase || '—').toUpperCase()}`, 28, 132);
    g.fillText(`ITER   ${e.run ? `${e.iteration || 0}/${e.run.iterations.length}` : '—'}`, 28, 166);
    const done = e.gates.filter((x) => x.result === 'passed').length;
    g.fillText(`GATES  ${done} passed`, 28, 200);
    const tests = e.run ? e.run.tests : [];
    const gr = tests.filter((t) => t.status === 'green').length;
    g.fillStyle = '#16314d'; g.fillRect(28, 216, 440, 16);
    g.fillStyle = '#4cd18a'; g.fillRect(28, 216, tests.length ? 440 * (gr / tests.length) : 0, 16);
    this.holoTex.needsUpdate = true;

    const gt = e.activeGate;
    const colors = { 'in-review': 0xffb454, passed: 0x4cd18a, failed: 0xff5d5d };
    this.gateRingMat.color.setHex(gt ? colors[gt.result] : 0x4c5a74);
    this.gateLabel.element.innerHTML = gt ? `GATE ${gt.id} · ${gt.name} · <b>${gt.result.toUpperCase()}</b>` : '';
    this.gateLabel.element.style.display = gt ? '' : 'none';

    const r = this.reqCanvas.getContext('2d');
    r.clearRect(0, 0, 512, 256);
    r.fillStyle = 'rgba(8,16,30,0.78)'; r.strokeStyle = '#8d97a8'; r.lineWidth = 3;
    r.beginPath(); r.roundRect(6, 6, 500, 244, 18); r.fill(); r.stroke();
    r.fillStyle = '#ffb454'; r.font = 'bold 30px ui-monospace, monospace';
    r.fillText(e.run ? 'REQUEST RECEIVED' : 'SERVICE DESK', 24, 56);
    r.fillStyle = '#cfe8ff'; r.font = '24px ui-sans-serif, system-ui';
    const t = e.run ? e.run.title : 'Submit a new or enhancement request';
    const words = t.split(' ');
    let line = ''; let y = 108;
    for (const w of words) {
      if (r.measureText(line + w).width > 460) { r.fillText(line, 24, y); line = ''; y += 32; if (y > 220) break; }
      line += w + ' ';
    }
    if (y <= 220) r.fillText(line, 24, y);
    this.reqTex.needsUpdate = true;
  }

  updateQAWall() {
    const tests = this.engine.run ? this.engine.run.tests : [];
    const c = (s) => tests.filter((t) => t.status === s).length;
    const g = this.qaCanvas.getContext('2d');
    g.clearRect(0, 0, 512, 256);
    g.fillStyle = '#08101e'; g.fillRect(0, 0, 512, 256);
    g.fillStyle = '#24b3d1'; g.font = 'bold 30px ui-monospace, monospace';
    g.fillText('PLAYWRIGHT', 24, 46);
    const rows = [['RED', c('red'), '#ff6b6b'], ['GREEN', c('green'), '#4cd18a'], ['FAILED', c('failed'), '#ffb454'], ['PLANNED', c('planned'), '#7b8aa5']];
    g.font = '28px ui-monospace, monospace';
    rows.forEach(([n, v, col], i) => {
      g.fillStyle = col; g.fillText(`${n.padEnd(8)} ${v}`, 24, 98 + i * 40);
    });
    this.qaTex.needsUpdate = true;
  }

  /* ------------------------------ packets ------------------------------ */
  spawnPacket({ from, to, label, dir }) {
    if (!this.agentViews[from] || !this.agentViews[to]) return;
    const color = dir === 'up' ? 0xffb454 : 0x4cc9f0;
    const mesh = new THREE.Mesh(new THREE.OctahedronGeometry(0.2), new THREE.MeshBasicMaterial({ color }));
    const lab = this.tag(label, 'pkt-tag');
    lab.position.set(0, 0.45, 0);
    mesh.add(lab);
    this.scene.add(mesh);
    this.packets.push({ mesh, from, to, t: 0, dur: 1.8 });
    this.packetCount++;
  }
  clearPackets() {
    this.packets.forEach((p) => { p.mesh.traverse((o) => o.element && o.element.remove()); this.scene.remove(p.mesh); });
    this.packets = [];
  }

  /* ------------------------------ interaction ------------------------------ */
  pick(e) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const v = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.ray.setFromCamera(v, this.camera);
    const hits = this.ray.intersectObjects(Object.values(this.agentViews).map((a) => a.grp), true).filter((h) => h.object.userData.agentId);
    if (hits.length) this.onSelect(hits[0].object.userData.agentId);
  }

  presets() {
    const p = { overview: [[26, 56, 62], [0, 0, 2]], top: [[0, 78, 8], [0, 0, 2]] };
    for (const z of Object.values(ZONES)) {
      const south = z.c[1] <= 0 && z.door === 's';
      p[z.id] = [[z.c[0] + 7, 11, z.c[1] + 13], [z.c[0], 0.6, z.c[1]]];
      if (south) p[z.id] = [[z.c[0] + 6, 12, z.c[1] + 14], [z.c[0], 0.6, z.c[1]]];
    }
    return p;
  }

  flyTo(name, dur = 1.1) {
    const p = this.presets()[name];
    if (!p) return;
    if (!dur) { this.camera.position.set(...p[0]); this.controls.target.set(...p[1]); return; }
    this.tween = { t: 0, dur, fromP: this.camera.position.clone(), fromT: this.controls.target.clone(), toP: new THREE.Vector3(...p[0]), toT: new THREE.Vector3(...p[1]) };
  }

  setLines(v) { this.showLines = v; this.lines.visible = v; }
  setTags(v) { this.showTags = v; this.labels.domElement.classList.toggle('hide-tags', v); }
  setAuto(v) { this.auto = v; }

  resize() {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
  }

  agentWorld(id) {
    const g = this.agentViews[id].grp.position;
    return [g.x, g.z];
  }

  /* ------------------------------ frame update ------------------------------ */
  update(dt, simDt) {
    this.time += dt;
    const eng = this.engine;
    for (const a of eng.agents) {
      const v = this.agentViews[a.id];
      v.grp.position.set(a.pos[0], 0, a.pos[1]);
      v.grp.rotation.y = lerpAngle(v.grp.rotation.y, a.heading, Math.min(1, dt * 10));
      const t = this.time * 1 + v.phase;
      const seatedDrop = a.seated ? -0.02 : 0;
      v.grp.position.y = seatedDrop;
      const sc = v.tier === 0 ? 1.12 : 1;
      if (a.state === 'walking' && a.path.length) {
        const s = Math.sin(t * 9) * 0.7;
        v.legL.rotation.x = s; v.legR.rotation.x = -s;
        v.armL.rotation.x = -s * 0.8; v.armR.rotation.x = s * 0.8;
        v.grp.position.y = Math.abs(Math.sin(t * 9)) * 0.05;
      } else if (a.seated) {
        v.legL.rotation.x = v.legR.rotation.x = -Math.PI / 2 + 0.1;
        v.grp.position.y = -0.1 * sc;
        if (a.state === 'working') {
          v.armL.rotation.x = -1.15 + Math.sin(t * 15) * 0.12;
          v.armR.rotation.x = -1.15 + Math.cos(t * 13) * 0.12;
        } else if (a.state === 'meeting') {
          v.armL.rotation.x = -0.5 + Math.sin(t * 2) * 0.1;
          v.armR.rotation.x = -0.9 + Math.sin(t * 3.1) * 0.4;
        } else v.armL.rotation.x = v.armR.rotation.x = -0.5;
      } else {
        v.legL.rotation.x = v.legR.rotation.x = 0;
        v.armL.rotation.x = v.armR.rotation.x = Math.sin(t * 1.5) * 0.05;
        if (a.state === 'working') { v.armL.rotation.x = -1.1 + Math.sin(t * 15) * 0.12; v.armR.rotation.x = -1.1; }
      }
      v.torso.scale.y = 1 + Math.sin(t * 2) * 0.012;
      v.orbMat.color.setHex(STATE_COLOR[a.state] || STATE_COLOR.idle);
      v.ring.material.opacity = a.state === 'working' || a.state === 'meeting' ? 0.6 + Math.sin(this.time * 6) * 0.35 : 0.8;
      if (a.bubble !== v.lastBubble) {
        v.lastBubble = a.bubble;
        v.bubbleEl.textContent = a.bubble;
        v.bubbleEl.style.display = a.bubble ? 'block' : 'none';
        v.label.element.classList.toggle('active', !!a.bubble);
      }
      const sm = this.screens && this.screens[a.id];
      if (sm) sm.emissiveIntensity = a.state === 'working' && a.seated ? 0.8 + Math.sin(this.time * 9 + v.phase) * 0.15 : 0.12;
    }

    // hierarchy lines
    if (this.showLines) {
      const arr = this.lines.geometry.attributes.position.array;
      this.linkPairs.forEach(([a, b], i) => {
        const pa = this.agentViews[a].grp.position;
        const pb = this.agentViews[b].grp.position;
        arr.set([pa.x, 2.15, pa.z, pb.x, 2.15, pb.z], i * 6);
      });
      this.lines.geometry.attributes.position.needsUpdate = true;
    }

    // packets (travel in simulated time)
    for (let i = this.packets.length - 1; i >= 0; i--) {
      const p = this.packets[i];
      p.t += simDt / p.dur;
      const A = this.agentViews[p.from].grp.position;
      const B = this.agentViews[p.to].grp.position;
      const k = Math.min(1, p.t);
      p.mesh.position.set(A.x + (B.x - A.x) * k, 2.6 + Math.sin(Math.PI * k) * 2.2, A.z + (B.z - A.z) * k);
      p.mesh.rotation.y += dt * 4;
      if (p.t >= 1) {
        const el = this.agentViews[p.to].label.element;
        el.classList.add('recv');
        setTimeout(() => el.classList.remove('recv'), 700);
        p.mesh.traverse((o) => o.element && o.element.remove());
        this.scene.remove(p.mesh);
        this.packets.splice(i, 1);
      }
    }

    // ambient animation
    this.holoRings.forEach((r, i) => (r.rotation.z += dt * (0.6 + i * 0.3)));
    this.holo.position.y = 2.4 + Math.sin(this.time * 1.4) * 0.08;
    this.holoPanel.quaternion.copy(this.camera.quaternion);
    this.reqPanel.quaternion.copy(this.camera.quaternion);
    this.leds.forEach((m, i) => m.color.setHex(Math.sin(this.time * 5 + i * 2) > -0.3 ? 0x66ff99 : 0x1a5c36));

    // camera
    if (this.tween) {
      const tw = this.tween;
      tw.t += dt / tw.dur;
      const k = Math.min(1, tw.t);
      const e = k * k * (3 - 2 * k);
      this.camera.position.lerpVectors(tw.fromP, tw.toP, e);
      this.controls.target.lerpVectors(tw.fromT, tw.toT, e);
      if (k >= 1) this.tween = null;
    } else if (this.auto) {
      const act = eng.agents.filter((a) => a.state !== 'idle');
      if (act.length) {
        const cx = act.reduce((s, a) => s + a.pos[0], 0) / act.length;
        const cz = act.reduce((s, a) => s + a.pos[1], 0) / act.length;
        const tgt = new THREE.Vector3(cx, 0.6, cz);
        this.controls.target.lerp(tgt, Math.min(1, dt * 1.5));
        const want = tgt.clone().add(new THREE.Vector3(14, 16, 20));
        this.camera.position.lerp(want, Math.min(1, dt * 0.8));
      }
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
  }
}
