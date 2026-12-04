/** Pure boxing modules: bake data, hitboxes, strikes, damage, spray, reactions, face. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseGoreData } from '../../src/boxing/GoreData.js';
import { Hitboxes, regionOf } from '../../src/boxing/Hitboxes.js';
import { Strike, punchType, GLOVE_R, MIN_SPEED } from '../../src/boxing/Strike.js';
import { Damage, headZone, bodyZone } from '../../src/boxing/Damage.js';
import { Spray } from '../../src/boxing/Spray.js';
import { Reaction, reactionClips, GUARD } from '../../src/boxing/Reaction.js';
import { Face, FACE_MORPHS } from '../../src/boxing/Face.js';

const file = readFileSync(new URL('../../assets/models/boxer_gore.bin', import.meta.url));
const gore = parseGoreData(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength));
/** Seeded rand (mulberry32). */
const rng = (s = 1) => () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
/** Column-major uniform scale + translation. */
const mat = (s, x, y, z) => Float64Array.from([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1]);

test('GoreData: the baked file parses, has fitted capsules for every region and the reaction clips', () => {
  const h = gore.header;
  assert.equal(gore.flow.length, h.flowSize * h.flowSize * 4);
  assert.equal(gore.samples.length, h.samples * 8);
  const regions = new Set(h.capsules.map((c) => regionOf(c.name)));
  for (const r of ['head', 'neck', 'chest', 'abdomen', 'belly', 'pelvis', 'upperarm_l', 'forearm_r', 'fist_l', 'thigh_r', 'shin_l']) assert.ok(regions.has(r), r);
  const head = h.capsules.filter((c) => c.name.startsWith('head'));
  for (const c of head) assert.ok(c.r > 6 && c.r < 11, `head radius ${c.r} cm`); // a head is ~15-17 cm across
  for (const n of reactionClips()) assert.ok(h.clips[n], n);
  assert.equal(h.eyes.length, 2);
  assert.throws(() => parseGoreData(new ArrayBuffer(4)));
});

/** One capsule standing at the origin, 1 m tall (in cm, joint scale 0.01), radius 10 cm. */
function post() {
  const hb = new Hitboxes([{ name: 'head_a', joint: 0, a: [0, 0, 0], b: [0, 100, 0], r: 10 }]);
  hb.update([mat(0.01, 0, 0, 0)], 1 / 72);
  return hb;
}

test('Hitboxes: world capsules from joint matrices, radius scaled', () => {
  const hb = post();
  assert.deepEqual([...hb.b], [0, 1, 0].map((x) => Math.fround(x)));
  assert.ok(Math.abs(hb.r[0] - 0.1) < 1e-6);
});

test('Hitboxes.sweep: first touch of the glove surface, not the centre', () => {
  const hb = post();
  const h = hb.sweep(0.5, 0.5, 0, 0, 0.5, 0, GLOVE_R);
  assert.ok(h);
  assert.ok(Math.abs(h.t * 0.5 - (0.5 - 0.1 - GLOVE_R)) < 1e-4, `contact at ${h.t}`);
  assert.ok(Math.abs(h.x - 0.1) < 1e-4 && Math.abs(h.nx - 1) < 1e-6);
});

test('Hitboxes.sweep: a punch stopping 1 cm short touches nothing; a fast pass through is caught', () => {
  const hb = post();
  assert.equal(hb.sweep(0.5, 0.5, 0, 0.1 + GLOVE_R + 0.01, 0.5, 0, GLOVE_R), null);
  assert.ok(hb.sweep(-1, 0.5, 0.05, 1, 0.5, 0.05, GLOVE_R)); // 2 m in one frame (144 m/s) still hits
  assert.equal(hb.sweep(-1, 0.5, 0.2, 1, 0.5, 0.2, GLOVE_R), null); // passes 20 cm off the axis: clear
});

test('Hitboxes.sweep: a body moving into a still glove is struck, with the relative velocity', () => {
  const hb = post();
  hb.update([mat(0.01, 0.1, 0, 0)], 1 / 72); // body moved 10 cm toward +X this frame
  const clear = 0.2 + GLOVE_R + 0.01; // still clear of the moved surface
  assert.equal(hb.sweep(clear, 0.5, 0, clear, 0.5, 0, GLOVE_R), null);
  const g2 = 0.1 + GLOVE_R + 0.05; // was 5 cm clear; the surface swept through it
  const h = hb.sweep(g2, 0.5, 0, g2, 0.5, 0, GLOVE_R);
  assert.ok(h, 'leaning into the glove is a hit');
  assert.ok(h.vx < -5, `relative approach ${h.vx}`);
});

test('Strike: approach speed, minimum speed, lock until the glove backs off', () => {
  const hb = post(), st = new Strike(hb), dt = 1 / 72;
  const g = (x) => mat(1, x, 0.5, 0);
  st.gloves[1].track(g(0.4), dt);
  st.gloves[1].track(g(0.4 - 6 * dt), dt); // 6 m/s toward the post, still clear
  assert.equal(st.test(1, 1, 0), null);
  st.gloves[1].track(g(0.1), dt);
  const b = st.test(1, 1, 0);
  assert.ok(b && Math.abs(b.speed - 0.1 / dt * 0 - b.speed) < 1e-9);
  assert.ok(b.speed > 10, `speed ${b.speed}`); // 0.13 m this frame
  assert.equal(b.region, 'head');
  // still pressed in: no second hit; pull out past RELEASE and come back: hits again
  st.gloves[1].track(g(0.05), dt); assert.equal(st.test(1, 1, 0), null);
  st.gloves[1].track(g(0.4), dt); assert.equal(st.test(1, 1, 0), null);
  st.gloves[1].track(g(0.15), dt); assert.ok(st.test(1, 1, 0));
  // a slow touch is not a blow
  const st2 = new Strike(post());
  st2.gloves[0].track(g(0.1 + GLOVE_R + 0.005), dt);
  st2.gloves[0].track(g(0.1 + GLOVE_R - 0.005), dt); // 0.72 m/s
  assert.ok(MIN_SPEED > 0.72);
  assert.equal(st2.test(0, 1, 0), null);
  assert.equal(st2.touches, 1);
});

test('punchType: straight, hook, uppercut', () => {
  assert.equal(punchType(6, 0.5, 0.3), 'straight');
  assert.equal(punchType(2, 5, 0), 'hook');
  assert.equal(punchType(1.5, 0.5, 4), 'uppercut');
});

test('Damage zones: head from the eyes, body from the normal', () => {
  const [ex, ey, ez] = gore.header.eyes[0];
  assert.equal(headZone(0, ey - 11, ez, ey, ez), 'chin');
  assert.equal(headZone(0, ey - 3, ez + 3, ey, ez), 'nose');
  assert.equal(headZone(ex, ey + 1.5, ez, ey, ez), 'brow_l');
  assert.equal(headZone(-7, ey, ez - 5, ey, ez), 'temple_r');
  assert.equal(bodyZone('abdomen', -0.8, 0.3), 'liver'); // his right side
  assert.equal(bodyZone('abdomen', 0, 1), 'solar');
  assert.equal(bodyZone('belly', 0.3, -0.9), 'kidney_l');
  assert.equal(bodyZone('forearm_l', 0, 1), 'guard');
});

test('Damage: chin hook outweighs a forehead jab; guard blocks without gore; load drops him', () => {
  const a = new Damage(rng(3));
  const jab = a.hit('forehead', 5, 'straight');
  const e1 = jab.effect, l1 = a.headLoad;
  const hook = a.hit('chin', 5, 'hook');
  assert.ok(hook.effect > e1 * 3);
  assert.ok(a.headLoad - l1 > l1);
  const blk = a.hit('guard', 8, 'straight');
  assert.equal(blk.react, 'block'); assert.equal(blk.cut, 0); assert.equal(blk.bruise, 0);
  const b = new Damage(rng(5));
  let kd = false;
  for (let i = 0; i < 30 && !kd; i++) kd = b.hit('jaw_l', 7, 'hook').react === 'knockdown';
  assert.ok(kd, 'sustained hard hooks knock him down');
  assert.ok(b.dazed > 0);
});

test('Damage: brow cuts get likelier with swelling; nose bleeds; liver shot is delayed', () => {
  let cuts = 0;
  for (let s = 1; s <= 40; s++) { const d = new Damage(rng(s)); for (let i = 0; i < 6; i++) if (d.hit('brow_l', 6, 'hook').cut > 0) { cuts++; break; } }
  assert.ok(cuts > 25, `cut in ${cuts}/40 fights`);
  let nose = 0;
  for (let s = 1; s <= 40; s++) if (new Damage(rng(s)).hit('nose', 6, 'straight').nosebleed > 0) nose++;
  assert.ok(nose > 25);
  let liver = null;
  for (let s = 1; s <= 40 && !liver; s++) { const r = new Damage(rng(s)).hit('liver', 7, 'hook'); if (r.react === 'liver') liver = r; }
  assert.ok(liver && liver.delay >= 0.5 && liver.delay <= 1.4);
});

test('Spray: drops fly, slow by drag (mist more), land on the floor as splats; pool bounded', () => {
  const sp = new Spray(16, rng(2));
  sp.emit(0, 1.6, 0, 0, 0, 1, 0, 0, 6, 40, 1); // more than the pool: oldest recycled
  assert.equal(sp.n, 16);
  let splats = 0;
  for (let i = 0; i < 400 && sp.n; i++) { sp.step(1 / 72, 0); splats += sp.nSplats; for (let k = 0; k < sp.nSplats; k++) { assert.equal(sp.splats[k].y, 0); assert.ok(sp.splats[k].size > 0 && sp.splats[k].size <= 0.06); } }
  assert.equal(sp.n, 0); assert.equal(splats, 16);
  // drag: a 0.2 mm drop loses far more speed in 0.1 s than a 2 mm one
  const one = (r) => { const s = new Spray(1); s.emit(0, 5, 0, 0, 0, 1, 0, 0, 0, 1, 0); s.r[0] = r; s.v.set([0, 0, 8]); for (let i = 0; i < 7; i++) s.step(1 / 72, -100); return s.v[2]; };
  assert.ok(one(0.0002) < one(0.002) * 0.6);
  // walls via the ray callback
  const w = new Spray(4, rng(9)); w.emit(0, 1.5, 0, 0, 0, 1, 0, 0, 5, 4, 1);
  for (let i = 0; i < 100 && w.n; i++) w.step(1 / 72, 0, (ox, oy, oz, dx, dy, dz, max, out) => { if (dz <= 0 || oz + dz * max < 0.5) return false; out[0] = (0.5 - oz) / dz; out[1] = 0; out[2] = 0; out[3] = -1; return true; });
  assert.equal(w.n, 0);
});

test('Reaction: the head moves with the punch; reactions hand back to the guard', () => {
  const r = new Reaction(gore.header.clips, rng(4));
  const d = new Damage(rng(4)).hit('jaw_l', 4.5, 'hook');
  // a hook from his left drives his head to his right (-X)
  const counts = {};
  for (let i = 0; i < 30; i++) { r.state = 'guard'; r.last = ''; r.onBlow(d, -1, 0, -0.2); counts[r.clip] = (counts[r.clip] || 0) + 1; }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
  assert.ok(gore.header.clips[top].head[0] < 0, `${top} moves the head the wrong way`);
  assert.equal(r.state, 'react');
  for (let t = 0; t < 3; t += 1 / 72) r.update(1 / 72, 0);
  assert.equal(r.state, 'guard'); assert.ok(GUARD.includes(r.clip));
});

test('Reaction: knockdown → on the knee for a count → up; liver shot folds after its delay', () => {
  const r = new Reaction(gore.header.clips, rng(6));
  r.onBlow(/** @type {any} */ ({ react: 'knockdown', head: true }), 0, 0, -1);
  const seen = new Set(); let gotUp = false, downFor = 0;
  for (let t = 0; t < 20 && !gotUp; t += 1 / 72) { r.update(1 / 72, 0.6); seen.add(r.state); if (r.state === 'down') downFor += 1 / 72; gotUp = r.gotUp; }
  assert.ok(seen.has('falling') && seen.has('down') && seen.has('rising') && gotUp, [...seen].join());
  assert.ok(downFor > 4 && downFor < 10, `count ${downFor}`);
  const l = new Reaction(gore.header.clips, rng(7));
  l.onBlow(/** @type {any} */ ({ react: 'liver', head: false, delay: 0.8 }), 1, 0, 0);
  for (let t = 0; t < 0.7; t += 1 / 72) l.update(1 / 72, 0);
  assert.equal(l.state, 'pending');
  for (let t = 0; t < 0.2; t += 1 / 72) l.update(1 / 72, 0);
  assert.equal(l.clip, 'Livershot_Knockdown');
});

test('Face: blinks, flinches on a blow, a swollen eye closes', () => {
  const dict = Object.fromEntries(FACE_MORPHS.map((n, i) => [n, i]));
  const f = new Face(dict, rng(8)), inf = new Float32Array(16), s = { dazed: 0, swellL: 0, swellR: 0, down: false };
  let blinked = false;
  for (let t = 0; t < 8; t += 1 / 72) { f.update(1 / 72, s, inf); if (inf[dict.Blink_L] > 0.9) blinked = true; }
  assert.ok(blinked);
  f.hit(0.8); f.update(1 / 72, s, inf);
  assert.equal(inf[dict.Blink_R], 1);
  for (let t = 0; t < 3; t += 1 / 72) f.update(1 / 72, { ...s, swellL: 1.2 }, inf);
  assert.ok(inf[dict.Blink_L] > 0.9 && inf[dict.Blink_R] < 0.5);
});

test('Hitboxes (surface): a glove inside the head capsule but off the face is not "touching"; it lands on the face and releases off it', () => {
  // a fat capsule (r 20 cm) around a "face": surface points on a 10 cm sphere (joint units = cm, matrix scale 0.01)
  const pts = [];
  for (let i = 0; i < 400; i++) {
    const u = (i + 0.5) / 400, th = Math.acos(1 - 2 * u), ph = i * 2.39996;
    const nx = Math.sin(th) * Math.cos(ph), ny = Math.cos(th), nz = Math.sin(th) * Math.sin(ph);
    pts.push(nx * 10, 50 + ny * 10, nz * 10, nx, ny, nz, 0, 0);
  }
  const hb = new Hitboxes([{ name: 'head_a', joint: 0, a: [0, 50, 0], b: [0, 50.01, 0], r: 20 }], { samples: new Float32Array(pts), ranges: [[0, 400]] });
  hb.update([mat(0.01, 0, 0, 0)], 1 / 72);
  const st = new Strike(hb), dt = 1 / 72, g = (x) => mat(1, x, 0.5, 0);
  const start = 0.1 + GLOVE_R + 0.03; // 3 cm off the face, inside the 20 cm capsule
  assert.ok(hb.gap(0, start, 0.5, 0, GLOVE_R) < 0, 'starts inside the capsule');
  assert.equal(hb.touching(start, 0.5, 0, GLOVE_R, 0), 0, 'surface-solved capsules are never skipped');
  st.gloves[1].track(g(start), dt);
  st.gloves[1].track(g(start - 0.06), dt); // a short 4 m/s shot from close range
  const b = st.test(1, 1, 0);
  assert.ok(b, 'the close shot lands');
  assert.ok(Math.abs(Math.hypot(b.x, b.y - 0.5, b.z) - 0.1) < 0.005, 'on the face surface');
  // locked until 3 cm off the face (not off the fat capsule)
  st.gloves[1].track(g(0.1 + GLOVE_R + 0.01), dt); assert.equal(st.test(1, 1, 0), null);
  st.gloves[1].track(g(0.1 + GLOVE_R + 0.045), dt); assert.equal(st.test(1, 1, 0), null);
  assert.equal(st.gloves[1].lock, -1, 'released 4.5 cm off the face, still inside the capsule');
});
