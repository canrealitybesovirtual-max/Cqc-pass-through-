// Desktop replay of the user's real houses (the v0.4 and v0.5 headset sessions, tests/fixtures/house-v0{4,5}-device.json:
// the Space Setup snapshot v2 with its planes, volumes and the encoded global mesh, exactly as recorded on the Quest)
// in headless Chromium, through the real World (worker-free synchronous build with the mesh, the same layout, slabs
// and mesh occluder the headset draws).
//
//   NODE_PATH=$(npm root -g) node tests/e2e/replay-house.mjs    exit 0 = all checks passed
//
// What it checks (b0.1: the occluder that hides virtual things behind the real walls):
// - occlusion sweep: from every viewpoint the user walked (the recorded start, and a grid over the rooms walked),
//   eye at floor + 1.55 m, four 90° views, a person-sized capsule (r 0.22 m, 1.80 m) on the nav grid every 0.6 m
//   in scanned space (not behind the real walls, not on a door pocket).
//   Each capsule writes one bit with additive blending and no depth write, so capsules never hide each other; the
//   box occluder and the mesh occluder write depth as in the headset. Ground truth, independent of the world's own
//   boxes: a capsule is "behind real walls" when every one of 15 sight lines (5 heights × 3 across) crosses a real
//   Space Setup wall plane outside its door openings (corners joined): it must draw ZERO pixels. Capsules in plain
//   view (same room, ≥ 1.5 m) must draw.
// b0.1: the shooter's spawn, door-curtain and soldier checks were removed with the enemies.
import { createRequire } from 'node:module';
import { serve } from '../../tools/serve.mjs';

const require = createRequire(import.meta.url);

/**
 * Run the replay checks in an existing browser (emulate.mjs calls this), or standalone.
 * @param {any} browser playwright Browser
 * @param {number} port
 * @returns {Promise<{ name: string, pass: boolean, info: string }[]>}
 */
export async function runHouseReplay(browser, port) {
  const page = await browser.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  await page.route('**/__replay-house.html', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html><head><meta charset="utf-8"><script type="importmap">{ "imports": { "three": "/vendor/three/three.module.js", "three/addons/": "/vendor/three/addons/" } }</script></head><body style="margin:0;background:#000"></body></html>',
  }));
  /** @type {{ name: string, pass: boolean, info: string }[]} */
  const out = [];
  try {
    await page.goto(`http://localhost:${port}/__replay-house.html`);
    const res = await page.evaluate(replayInPage, HOUSES[0]);
    for (const c of res.checks) out.push(c);
    // v0.6: the v0.5 headset session's house (with its learned overlay): the same sweep
    const r5 = await page.evaluate(replayInPage, HOUSES[1]);
    for (const c of r5.checks) out.push({ ...c, name: c.name.replace(/^replay: /, 'replay v0.5: ') });
  } catch (e) {
    out.push({ name: 'replay: page run', pass: false, info: String(e && /** @type {any} */ (e).stack || e).slice(0, 800) });
  } finally {
    out.push({ name: 'replay: no console errors', pass: errors.length === 0, info: errors.slice(0, 3).join(' | ') });
    await page.close();
  }
  return out;
}

/** The recorded houses: v0.4 and v0.5 (with the learned overlay, v0.6). */
const HOUSES = [
  { fixture: '/tests/fixtures/house-v04-device.json', start: { x: -0.2256, z: 0.0093 }, walls: 20, anchors: [[-0.2256, 0.0093], [1.19, 1.73], [3.44, 7.96]] },
  { fixture: '/tests/fixtures/house-v05-device.json', fromFixture: true },
];

// ---------------------------------------------------------------------------
// Runs inside the page.
async function replayInPage(opts) {
  const THREE = await import('three');
  const { World, hydrateSnapshot, normalizeSnapshot } = await import('/src/world/World.js');
  const { NAV_WALK, NAV_POCKET, NAV_VIRTUAL } = await import('/src/world/NavGrid.js');
  /** @type {{ name: string, pass: boolean, info: string }[]} */
  const checks = [];
  const check = (name, pass, info = '') => checks.push({ name: `replay: ${name}`, pass: !!pass, info: String(info) });

  const json = await (await fetch(opts.fixture)).json();
  const snap = await hydrateSnapshot(normalizeSnapshot(json));
  // the recorded session: Roam, unbounded, start in the bedroom (play.world.zone)
  const X = json._session || null;
  const START = opts.fromFixture ? X.start : opts.start;
  const WALLS = opts.fromFixture ? X.expect.walls : opts.walls;
  const world = new World({ roam: true });
  world.build(snap, START, { roam: true, mesh: true });
  world.finishBake();
  const L = world.layout, nav = world.nav;
  check('the house builds from the recorded snapshot with its global mesh', world.built && world.meshTrisDrawn > 20000 && L.walls.length === WALLS,
    `walls ${L.walls.length}, mesh tris ${world.meshTrisDrawn}`);

  // ── ground truth (Space Setup wall planes, not the game's slabs) ──
  const real = L.walls.filter((w) => !w.inferred);
  // a wall end that meets another wall's end (within 15 cm) is extended 6 cm: corners are solid
  const ext = real.map((w) => {
    let e0 = 0, e1 = 0;
    for (const v of real) {
      if (v === w) continue;
      for (const [px, pz] of [[v.ax, v.az], [v.bx, v.bz]]) {
        if (Math.hypot(px - w.ax, pz - w.az) < 0.15) e0 = 0.06;
        if (Math.hypot(px - w.bx, pz - w.bz) < 0.15) e1 = 0.06;
      }
      // a T-junction: this end lies on the other wall's face
      const u0 = (w.ax - v.ax) * v.tx + (w.az - v.az) * v.tz, d0 = (w.ax - v.ax) * v.nx + (w.az - v.az) * v.nz;
      if (u0 > -0.05 && u0 < v.len + 0.05 && Math.abs(d0) < 0.15) e0 = 0.06;
      const u1 = (w.bx - v.ax) * v.tx + (w.bz - v.az) * v.tz, d1 = (w.bx - v.ax) * v.nx + (w.bz - v.az) * v.nz;
      if (u1 > -0.05 && u1 < v.len + 0.05 && Math.abs(d1) < 0.15) e1 = 0.06;
    }
    return { e0, e1 };
  });
  // does the segment eye → p cross real wall k's plane rectangle outside its openings (3 cm margin at opening edges)?
  const crossesWall = (k, ex, ey, ez, px, py, pz) => {
    const w = real[k];
    const da = (ex - w.ax) * w.nx + (ez - w.az) * w.nz, db = (px - w.ax) * w.nx + (pz - w.az) * w.nz;
    if ((da > 0) === (db > 0) || da === db) return false;
    const t = da / (da - db);
    const x = ex + (px - ex) * t, y = ey + (py - ey) * t, z = ez + (pz - ez) * t;
    const u = (x - w.ax) * w.tx + (z - w.az) * w.tz;
    if (u < -ext[k].e0 || u > w.len + ext[k].e1 || y < w.y0 - 0.02 || y > w.y1 + 0.02) return false;
    for (const op of w.openings) if (u > op.u0 - 0.03 && u < op.u1 + 0.03 && y > op.y0 - 0.03 && y < op.y1 + 0.03) return false;
    return true;
  };
  const blockedByWalls = (ex, ey, ez, px, py, pz) => { for (let k = 0; k < real.length; k++) if (crossesWall(k, ex, ey, ez, px, py, pz)) return true; return false; };
  const HS = [0.15, 0.5, 0.9, 1.3, 1.7];
  const behindWalls = (ex, ey, ez, x, z, fy) => {
    const d = Math.hypot(x - ex, z - ez) || 1, ax = -(z - ez) / d, az = (x - ex) / d;
    for (const h of HS) for (const s of [-0.22, 0, 0.22]) if (!blockedByWalls(ex, ey, ez, x + ax * s, fy + h, z + az * s)) return false;
    return true;
  };
  // unscanned: on a pocket / virtual floor, or behind the real walls (first real wall hit from its back in most directions)
  const firstWallSide = (x, z, dx, dz) => {
    let best = Infinity, side = 0;
    for (const w of real) {
      const qx = w.bx - w.ax, qz = w.bz - w.az, den = dx * qz - dz * qx;
      if (Math.abs(den) < 1e-9) continue;
      const wx = w.ax - x, wz = w.az - z, t = (wx * qz - wz * qx) / den, u = (wx * dz - wz * dx) / den;
      if (t <= 0 || u < 0 || u > 1 || t >= best) continue;
      best = t;
      side = (x - w.ax) * w.nx + (z - w.az) * w.nz > 0 ? 1 : -1;
    }
    return side;
  };
  const unscanned = (x, z) => {
    const i = nav.index(x, z);
    if (i >= 0 && (nav.flags[i] & (NAV_POCKET | NAV_VIRTUAL)) !== 0) return true;
    let front = 0, back = 0;
    for (let k = 0; k < 8; k++) {
      const s = firstWallSide(x, z, Math.cos(k * Math.PI / 4 + 0.1), Math.sin(k * Math.PI / 4 + 0.1));
      if (s > 0) front++; else if (s < 0) back++;
    }
    return back > front;
  };
  const nearDoor = (x, z) => L.doors.some((d) => Math.abs((x - d.cx) * d.tx + (z - d.cz) * d.tz) < d.width / 2 + 0.3 && Math.abs((x - d.cx) * d.nx + (z - d.cz) * d.nz) < 0.6);

  // ── where a person-sized thing can stand (scanned space: the unscanned space behind the walls was the shooter's
  // spawn ground, hidden by its door curtains; nothing stands there now) ──
  /** @type {{ x: number, z: number, kind: string }[]} */
  const P = [];
  const step = Math.max(1, Math.round(0.6 / nav.cell));
  for (let iz = 0; iz < nav.h; iz += step) {
    for (let ix = 0; ix < nav.w; ix += step) {
      const i = iz * nav.w + ix;
      if ((nav.flags[i] & NAV_WALK) !== 0) P.push({ x: nav.centerX(i), z: nav.centerZ(i), kind: 'nav' });
    }
  }
  for (const p of P) { p.fy = world.floorY(p.x, p.z); p.unscanned = unscanned(p.x, p.z) && !nearDoor(p.x, p.z); }
  const skipped = P.filter((p) => p.unscanned).length;
  for (let k = P.length - 1; k >= 0; k--) if (P[k].unscanned) P.splice(k, 1);

  // ── the player's viewpoints: the recorded start, and a grid over the rooms walked (bedroom, hall, living room) ──
  const rooms = opts.fromFixture ? new Set(X.roomsVisited)
    : new Set(opts.anchors.map(([x, z]) => world.roomAt(x, z)).filter((r) => r > 0));
  /** @type {{ x: number, z: number, y: number }[]} */
  const views = [{ x: START.x, z: START.z, y: world.floorY(START.x, START.z) + 1.55 }];
  const vs = Math.round(1.4 / nav.cell);
  for (let iz = 0; iz < nav.h; iz += vs) {
    for (let ix = 0; ix < nav.w; ix += vs) {
      const i = iz * nav.w + ix;
      if (!rooms.has(nav.room[i]) || (nav.flags[i] & NAV_WALK) === 0) continue;
      const x = nav.centerX(i), z = nav.centerZ(i);
      views.push({ x, z, y: world.floorY(x, z) + 1.55 });
    }
  }

  // ── renderer ──
  const S = 192;
  const canvas = document.createElement('canvas');
  canvas.width = S; canvas.height = S;
  document.body.appendChild(canvas);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: true });
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.setClearColor(0x000000, 0);
  const rt = new THREE.WebGLRenderTarget(S, S, { depthBuffer: true });
  const scene = new THREE.Scene();
  for (const m of world.warmMeshes()) { m.updateMatrix(); scene.add(m); }
  // 92° faces overlap their neighbours, and the outer EDGE pixels of each face are not counted: a one-pixel
  // rasterisation crack at the frustum's side planes (SwiftShader) is not a hole in the occluders
  const cam = new THREE.PerspectiveCamera(92, 1, 0.02, 50); // the play near plane (0.02 m) and far (50 m)
  const EDGE = 2;
  const capGeo = new THREE.CapsuleGeometry(0.22, 1.36, 4, 10);
  const BITS = 24;
  const proxies = [];
  for (let b = 0; b < BITS; b++) {
    const ch = b >> 3, v = (1 << (b & 7)) / 255;
    const mat = new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, depthTest: true, toneMapped: false });
    mat.color.setRGB(ch === 0 ? v : 0, ch === 1 ? v : 0, ch === 2 ? v : 0, THREE.LinearSRGBColorSpace);
    const m = new THREE.Mesh(capGeo, mat);
    m.frustumCulled = false;
    m.visible = false;
    scene.add(m);
    proxies.push(m);
  }
  const px = new Uint8Array(S * S * 4);
  const counts = new Uint32Array(BITS);
  // ── the sweep ──
  const leaks = [];
  let hiddenPairs = 0, visibleDrawn = 0, visiblePairs = 0;
  for (let vi = 0; vi < views.length; vi++) {
    const V = views[vi];
    const list = [];
    for (const p of P) {
      const d = Math.hypot(p.x - V.x, p.z - V.z);
      if (d < 0.6) continue;
      const hidden = behindWalls(V.x, V.y, V.z, p.x, p.z, p.fy);
      list.push({ p, hidden, d });
    }
    const pix = new Uint32Array(list.length);
    for (let b0 = 0; b0 < list.length; b0 += BITS) {
      const n = Math.min(BITS, list.length - b0);
      for (let b = 0; b < BITS; b++) {
        proxies[b].visible = b < n;
        if (b < n) { const p = list[b0 + b].p; proxies[b].position.set(p.x, p.fy + 0.9, p.z); }
      }
      for (let f = 0; f < 4; f++) {
        cam.position.set(V.x, V.y, V.z);
        cam.rotation.set(0, f * Math.PI / 2, 0);
        cam.updateMatrixWorld();
        renderer.setRenderTarget(rt);
        renderer.clear();
        renderer.render(scene, cam);
        renderer.readRenderTargetPixels(rt, 0, 0, S, S, px);
        counts.fill(0);
        for (let i = 0; i < S * S; i++) {
          const ix = i % S, iy = (i - ix) / S;
          if (ix < EDGE || iy < EDGE || ix >= S - EDGE || iy >= S - EDGE) continue;
          const o = i * 4, bits = px[o] | (px[o + 1] << 8) | (px[o + 2] << 16);
          if (bits === 0) continue;
          for (let b = 0; b < n; b++) if (bits & (1 << b)) counts[b]++;
        }
        for (let b = 0; b < n; b++) pix[b0 + b] += counts[b];
      }
    }
    for (let k = 0; k < list.length; k++) {
      const { p, hidden, d } = list[k];
      if (hidden) {
        hiddenPairs++;
        if (pix[k] > 0) leaks.push({ view: [+V.x.toFixed(2), +V.z.toFixed(2)], at: [+p.x.toFixed(2), +p.z.toFixed(2)], kind: p.kind, why: 'wall', px: pix[k], d: +d.toFixed(1) });
      } else if (d > 1.5 && world.roomAt(p.x, p.z) === world.roomAt(V.x, V.z) && world.roomAt(p.x, p.z) > 0) {
        visiblePairs++;
        if (pix[k] > 0) visibleDrawn++;
      }
    }
  }
  // v0.6: every leak is drawn again alone (one capsule, the same view): the batch's additive bits can carry into a
  // neighbour's bit where a capsule's own triangles meet on a pixel (the v0.5 house: one 1-px "leak" that drew
  // nothing alone)
  for (const m of proxies) m.visible = false;
  let carried = 0;
  for (let k = leaks.length - 1; k >= 0; k--) {
    const l = leaks[k], V = { x: l.view[0], z: l.view[1] };
    const vv = views.find((q) => Math.abs(q.x - V.x) < 0.006 && Math.abs(q.z - V.z) < 0.006);
    const pp = P.find((q) => Math.abs(q.x - l.at[0]) < 0.006 && Math.abs(q.z - l.at[1]) < 0.006);
    if (!vv || !pp) continue;
    proxies[0].visible = true;
    proxies[0].position.set(pp.x, pp.fy + 0.9, pp.z);
    let n = 0;
    for (let f = 0; f < 4; f++) {
      cam.position.set(vv.x, vv.y, vv.z);
      cam.rotation.set(0, f * Math.PI / 2, 0);
      cam.updateMatrixWorld();
      renderer.setRenderTarget(rt);
      renderer.clear();
      renderer.render(scene, cam);
      renderer.readRenderTargetPixels(rt, 0, 0, S, S, px);
      for (let i = 0; i < S * S; i++) {
        const ix = i % S, iy = (i - ix) / S;
        if (ix < EDGE || iy < EDGE || ix >= S - EDGE || iy >= S - EDGE) continue;
        if (px[i * 4] & 1) n++;
      }
    }
    proxies[0].visible = false;
    if (n === 0) { leaks.splice(k, 1); carried++; }
  }
  const wallLeaks = leaks;
  const sum = (a) => a.reduce((s, l) => s + l.px, 0);
  const worst = (a) => a.slice().sort((x, y) => y.px - x.px).slice(0, 4).map((l) => `${l.kind} (${l.at}) from (${l.view}) ${l.px} px`).join('; ');
  check(`no pixels of a person-sized object through real walls (${views.length} viewpoints × ${P.length} places, ${hiddenPairs} hidden pairs; ${skipped} unscanned places skipped)`, wallLeaks.length === 0,
    `${wallLeaks.length} leaks, ${sum(wallLeaks)} px: ${worst(wallLeaks)}`);
  check('the sweep sees objects in plain view (same room, ≥ 1.5 m)', visiblePairs > 50 && visibleDrawn >= 0.95 * visiblePairs, `${visibleDrawn}/${visiblePairs}`);
  const sweep = { views: views.length, places: P.length, hiddenPairs, wallLeaks: wallLeaks.length, wallLeakPx: sum(wallLeaks), visiblePairs, visibleDrawn, carried, notes: L.notes };
  renderer.dispose();
  return { checks, sweep };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop() || '')) {
  const { chromium } = require('playwright');
  const server = await serve(0);
  const port = /** @type {any} */ (server.address()).port;
  const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] });
  let checks = [];
  try { checks = await runHouseReplay(browser, port); } finally { await browser.close(); server.close(); }
  let failed = 0;
  for (const c of checks) {
    if (!c.pass) failed++;
    console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.info ? `  (${c.info})` : ''}`);
  }
  console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
  process.exit(failed ? 1 : 0);
}
