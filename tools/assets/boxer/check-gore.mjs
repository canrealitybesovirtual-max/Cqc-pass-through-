// Offline: the in-game Boxer (src/boxing) with real blows (a run of jabs and hooks to the face, a body shot), the
// GPU gore sim run for N seconds, then close-ups: face front, face 3/4, body. Prints the boxer report.
import { createRequire } from 'node:module'; const { chromium } = createRequire(import.meta.url)('playwright');
import { serve } from '../../serve.mjs';
const OUT = process.argv[2] || '.', SECS = +(process.argv[3] || 25);
const srv = await serve(8099);
const b = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const p = await b.newPage({ viewport: { width: 1500, height: 700 } });
p.on('pageerror', (e) => console.log('ERR', e.message)); p.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(m.type(), m.text().slice(0, 300)); });
await p.goto('http://localhost:8099/tools/assets/boxer/gore.html'); if (process.env.FORCE) await p.evaluate((f) => { window.FORCE = f; }, +process.env.FORCE); await p.waitForFunction('window.ready');
console.log(JSON.stringify(await p.evaluate(async (SECS) => {
  const THREE = await import('three');
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const { KTX2Loader } = await import('three/addons/loaders/KTX2Loader.js');
  const { MeshoptDecoder } = await import('three/addons/libs/meshopt_decoder.module.js');
  const { Boxer } = await import('/src/boxing/Boxer.js');
  const { parseGoreData } = await import('/src/boxing/GoreData.js');
  const { Blow } = await import('/src/boxing/Strike.js');
  const r = new THREE.WebGLRenderer({ antialias: true }); r.setSize(1500, 700); document.body.appendChild(r.domElement);
  r.outputColorSpace = THREE.SRGBColorSpace; r.toneMapping = THREE.ACESFilmicToneMapping;
  const g = await new GLTFLoader().setKTX2Loader(new KTX2Loader().setTranscoderPath('/vendor/three/addons/libs/basis/').detectSupport(r)).setMeshoptDecoder(MeshoptDecoder).loadAsync('/assets/models/boxer.glb');
  const gore = parseGoreData(await (await fetch('/assets/models/boxer_gore.bin')).arrayBuffer());
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0x8a8a8a);
  const { makeRoomEnvironment } = await import('/src/core/Renderer.js');
  scene.environment = makeRoomEnvironment(r);
  const d = new THREE.DirectionalLight(0xffffff, 1.5); d.position.set(1, 3, 2); scene.add(d);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xb0a89a, roughness: 0.8 })); floor.rotation.x = -Math.PI / 2; scene.add(floor);
  let seed = 7; const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const B = new Boxer({ renderer: r, scene, model: g, gore, rand }); B.warmUp();
  B.place(0, 0, 0, 0); // facing +Z (the player at +Z)
  const player = { head: new THREE.Vector3(0, 1.7, 1.2), valid: true };
  const world = { built: true, floorY: () => 0, raycast: () => false };
  const dt = 1 / 30, v = new THREE.Vector3();
  const step = (n) => { for (let i = 0; i < n; i++) B.update(dt, B.time + dt, null, player, world); };
  step(10);
  // a blow: the glove arrives along `dir` (world) at a joint-relative spot, the contact found by the real sweep
  const blow = (joint, off, dir, speed, hand) => {
    const bone = B.bones[gore.header.joints.indexOf('mixamorig' + joint)];
    const T = bone.localToWorld(v.set(...off));
    const D = new THREE.Vector3(...dir).normalize();
    const h = B.hb.sweep(T.x - D.x * 0.6, T.y - D.y * 0.6, T.z - D.z * 0.6, T.x, T.y, T.z, 0.065, guardMask);
    if (!h) return 'miss ' + joint;
    const s = new Blow(); s.hand = hand; s.capsule = h.capsule; s.region = B.hb.regions[h.capsule];
    s.type = Math.abs(D.x) > Math.abs(D.z) ? 'hook' : D.y > 0.6 ? 'uppercut' : 'straight';
    s.speed = speed; s.x = h.x; s.y = h.y; s.z = h.z; s.nx = h.nx; s.ny = h.ny; s.nz = h.nz; s.vx = D.x * speed; s.vy = D.y * speed; s.vz = D.z * speed;
    B.onBlow(s);
    return B.lastBlow.zone + (B.lastBlow.cut ? '(cut)' : '');
  };
  const guardMask = B.hb.regions.reduce((m, r, i) => (/arm|fist/.test(r) ? m | (1 << i) : m), 0); // past his guard
  const log = [];
  const face = [['Head', [0, 7, 9], [0, 0, -1], 6.5, 1], ['Head', [3, 9, 8], [-0.2, 0, -1], 6, 0], ['Head', [-3, 8, 8], [0.2, 0, -1], 6, 1], ['Head', [0, 3, 9], [0, 0.3, -1], 6.5, 0],
    ['Head', [5, 6, 4], [-1, 0, -0.3], 7, 1], ['Spine1', [-8, 0, 10], [0.6, 0.2, -1], 6, 0], ['Head', [-2.5, 9.5, 8], [0.1, 0, -1], 6.5, 1], ['Head', [0, 4.5, 10], [0, 0, -1], 7, 0]];
  for (const f of face) { log.push(blow(...f)); B.reaction.state = 'guard'; step(20); }
  B.reaction.state = 'guard'; B.damage.headLoad = 0;
  step(Math.round(SECS / dt));
  B.reaction.state = 'guard'; B.reaction.play('Boxing_3', 0.5, 0.01, true); B.seq = -1; step(3);
  // close-ups
  if (window.FORCE === 2) B.gore.U.uGoreDebug.value = 1;
  if (window.FORCE === 1) { const t = new THREE.DataTexture(new Float32Array([1, 1, 0, 0]), 1, 1, THREE.RGBAFormat, THREE.FloatType); t.needsUpdate = true; B.gore.U.tDamage.value = t; }
  const head = B.head.getWorldPosition(new THREE.Vector3());
  const shot = (cx, cw, eye, at, fov) => { const cam = new THREE.PerspectiveCamera(fov, cw / 700, 0.01, 20); cam.position.copy(eye); cam.lookAt(at);
    r.setViewport(cx, 0, cw, 700); r.setScissor(cx, 0, cw, 700); r.setScissorTest(true); r.render(scene, cam); };
  r.autoClear = true;
  shot(0, 500, new THREE.Vector3(head.x, head.y + 0.08, head.z + 0.55), new THREE.Vector3(head.x, head.y + 0.06, head.z), 30);
  shot(500, 500, new THREE.Vector3(head.x + 0.4, head.y + 0.05, head.z + 0.35), new THREE.Vector3(head.x, head.y + 0.03, head.z), 32);
  shot(1000, 500, new THREE.Vector3(0.2, 1.1, 1.9), new THREE.Vector3(0, 0.9, 0), 45);
  const G = B.gore, N = 512, rd = (t) => { const f = new Uint16Array(N * N * 4); r.readRenderTargetPixels(t, 0, 0, N, N, f); return f; };
  const H = THREE.DataUtils.fromHalfFloat, sum = (f, c) => { let s = 0, n = 0; for (let i = 0; i < N * N; i++) { const x = H(f[i * 4 + c]); s += x; if (x > 0.01) n++; } return [+s.toFixed(1), n]; };
  const dm = rd(G.dmg[G.cur]), bl = rd(G.blood[G.cur]);
  const pf = new Float32Array(N * N * 4); r.readRenderTargetPixels(G.posRT, 0, 0, N, N, pf);
  let lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9], cov = 0; for (let i = 0; i < N * N; i++) { if (pf[i * 4 + 3] < 0.5) continue; cov++; for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], pf[i * 4 + k]); hi[k] = Math.max(hi[k], pf[i * 4 + k]); } }
  const F = gore.flow; let both = 0, bothFlip = 0, fcov = 0; for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { const i = y * N + x, j = (N - 1 - y) * N + x; if (F[i * 4 + 3] > 0) fcov++; if (pf[i * 4 + 3] > 0.5 && F[i * 4 + 3] > 0) both++; if (pf[i * 4 + 3] > 0.5 && F[j * 4 + 3] > 0) bothFlip++; }
  const cen = [0, 0, 0]; let wsum = 0; for (let i = 0; i < N * N; i++) { const w = H(dm[i * 4]); if (w > 0.01 && pf[i * 4 + 3] > 0.5) { wsum += w; for (let k = 0; k < 3; k++) cen[k] += pf[i * 4 + k] * w; } }
  const bc = [0, 0, 0], sc = [0, 0, 0]; let bw = 0, sw2 = 0; for (let i = 0; i < N * N; i++) { const w = H(bl[i * 4]), q = H(bl[i * 4 + 2]); if (pf[i * 4 + 3] < 0.5) continue; if (w > 0.01) { bw += w; for (let k = 0; k < 3; k++) bc[k] += pf[i * 4 + k] * w; } if (q > 0.01) { sw2 += q; for (let k = 0; k < 3; k++) sc[k] += pf[i * 4 + k] * q; } }
  window.__bc = { blood: bc.map((x) => +(x / bw).toFixed(3)), src: sc.map((x) => +(x / sw2).toFixed(3)), wetPts: Array.from(B.wet.slice(0, 8)).map((x) => +x.toFixed(3)) };
  const dcen = cen.map((x) => +(x / wsum).toFixed(3));
  const hb = B.toBind(5, B.head.getWorldPosition(new THREE.Vector3()), new THREE.Vector3());
  B.toBind(5, B.head.getWorldPosition(new THREE.Vector3()), v); const hp = v.toArray().map((x) => +x.toFixed(1));
  const frag = window.__frag;
  return { frag, log, report: B.report(), drops: B.spray.n, splats: B.gore.nSplatsLive, wet: B.nWet, dmgR: sum(dm, 0), dmgA: sum(dm, 3), blood: sum(bl, 0), dry: sum(bl, 1), src: sum(bl, 2),
    dcen, bc: window.__bc, pos: { cov, fcov, both, bothFlip, lo: lo.map((x) => +x.toFixed(1)), hi: hi.map((x) => +x.toFixed(1)) }, headRest: hp, perM: hb, patched: !!B.body.material.onBeforeCompile, progs: r.info.programs.filter((q) => q.name === 'Boxer').map((q) => { const gl = r.getContext(); const sh = gl.getAttachedShaders(q.program); const src = sh.map((x) => gl.getShaderSource(x)); const f = src[1]; const i = f.indexOf('vec4 gb ='); window.__frag = f.slice(i - 400, i + 1400); return [src[0].includes('uSwell'), src[1].includes('gSkin = step'), src[1].includes('goreBump(-vViewPosition'), src[1].includes('roughnessFactor = mix(roughnessFactor, 0.78')]; }), matType: B.body.material.type, mats: B.meshes.map((m) => m.material.uuid.slice(0, 6) + ' ' + m.material.customProgramCacheKey()), uGore: G.U.uGoreOn.value };
}, SECS)));
await p.screenshot({ path: `${OUT}/boxer-gore.png` });
await b.close(); srv.close();
