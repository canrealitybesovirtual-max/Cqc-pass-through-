/** b0.4 pure fight modules: the flinch physics, the brain (defence, offence, footwork), the synthesised sounds. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseGoreData } from '../../src/boxing/GoreData.js';
import { Flinch, J_INDEX, chainFor, impulseOf } from '../../src/boxing/Flinch.js';
import { Brain, Senses, brainClips, ATTACKS, FOOT } from '../../src/boxing/Brain.js';
import { synthAll, VARIANTS } from '../../src/boxing/SoundSynth.js';

const file = readFileSync(new URL('../../assets/models/boxer_gore.bin', import.meta.url));
const meta = parseGoreData(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)).header.clips;
const rng = (s = 1) => () => { s |= 0; s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const I4 = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const DT = 1 / 72;

test('bake has every clip the brain asks for', () => {
  for (const n of brainClips()) assert.ok(meta[n], n);
});

test('Flinch: a blow swings the head by its momentum, capped, and the neck brings it back', () => {
  const peak = (speed) => {
    const f = new Flinch(), ch = chainFor('head'), J = impulseOf(speed, ch.m);
    // a hook on the side of the head: r = 10 cm above the neck pivot, J sideways → L about the forward axis
    f.impulse(J_INDEX.Head, 0, 0, 0.1 * J, I4, 1);
    let mx = 0;
    for (let i = 0; i < 72; i++) { f.step(DT); mx = Math.max(mx, Math.abs(f.th[J_INDEX.Head * 3 + 2])); }
    for (let i = 0; i < 144; i++) f.step(DT);
    return { mx, end: Math.abs(f.th[J_INDEX.Head * 3 + 2]) };
  };
  const soft = peak(3), hard = peak(8);
  assert.ok(soft.mx > 0.05 && soft.mx < 0.4, `a light shot turns the head ${soft.mx.toFixed(2)} rad`);
  assert.ok(hard.mx > soft.mx * 1.5, 'a harder shot swings it further');
  assert.ok(hard.mx <= 0.6 + 1e-9, 'never past the neck\'s range');
  assert.ok(soft.end < 0.01 && hard.end < 0.01, 'back to the mocap pose within 3 s');
  assert.ok(impulseOf(5, 35) > impulseOf(5, 6), 'the trunk takes more momentum than the head');
});

test('Flinch: the body is shoved and the shove bleeds off; a hard shot dips the hips', () => {
  const f = new Flinch(), out = new Float64Array(2);
  f.push(20, 0, 1);
  let x = 0;
  for (let i = 0; i < 72; i++) { f.rootStep(DT, out); x += out[0]; f.step(DT); }
  assert.ok(x > 0.02 && x < 0.08, `shoved ${x.toFixed(3)} m`);
  assert.ok(f.pushSpeed < 0.01, 'his feet catch him');
  const g = new Flinch(); g.push(0, 0, 1);
  let low = 0;
  for (let i = 0; i < 36; i++) { g.step(DT); low = Math.min(low, g.dip); }
  assert.ok(low < -0.02, `the hips dip ${low.toFixed(3)} m`);
});

/** Run the brain with a glove coming at his head; the first command, and when. */
function incoming(z0, vz, seed = 3, skill = 1) {
  const b = new Brain(meta, rng(seed)), s = new Senses();
  b.skill = skill; b.attackT = 99;
  s.dist = 0.9; s.gHas[1] = true;
  s.gp[3] = 0.04; s.gp[4] = 0; s.gp[5] = z0; s.gv[5] = vz;
  for (let t = 0; t < 0.6; t += DT) {
    const c = b.think(DT, s);
    if (c.type) return { c: { ...c }, t, left: (s.gp[5] - 0) / -vz };
    s.gp[5] += vz * DT;
    if (s.gp[5] < -0.3) break;
  }
  return null;
}

test('Brain: reads a straight in time and slips, ducks or covers before it lands', () => {
  const r = incoming(1.3, -3.2);
  assert.ok(r && r.c.type === 'evade', 'he reacts');
  assert.ok(r.left > 0.07, `with ${r.left.toFixed(2)} s to spare`);
  const seen = new Set();
  for (let k = 1; k < 30; k++) { const q = incoming(1.3, -3.2, k); if (q) seen.add(q.c.clip); }
  assert.ok(seen.size >= 3, `varied defence: ${[...seen].join(', ')}`);
});

test('Brain: a fast punch from close beats his reaction time', () => {
  const r = incoming(0.45, -9);
  assert.ok(!r || r.c.type !== 'evade', 'no evade');
});

test('Brain: presses — steps in out of range, punches what reaches when in range', () => {
  const b = new Brain(meta, rng(9)), s = new Senses();
  s.dist = 2.0;
  let c = null;
  for (let t = 0; t < 1.5 && !(c && c.type); t += DT) c = b.think(DT, s);
  assert.ok(c && c.type === 'step' && c.clip === FOOT.fwd, 'steps in');
  const a = new Brain(meta, rng(10)); s.dist = 0.75;
  const thrown = new Set();
  for (let t = 0; t < 30; t += DT) { const q = a.think(DT, s); if (q.type === 'attack') thrown.add(q.clip); }
  assert.ok(thrown.size >= 3, `throws a mix: ${[...thrown].join(', ')}`);
  for (const n of thrown) assert.ok(ATTACKS[n], n);
});

test('Brain: crowded against a wall he circles out instead of backing into it', () => {
  const b = new Brain(meta, rng(11)), s = new Senses();
  s.dist = 0.4; s.canBack = false; b.attackT = 99;
  let c = null;
  for (let t = 0; t < 1 && !(c && c.type); t += DT) c = b.think(DT, s);
  assert.ok(c && c.type === 'step' && (c.clip === FOOT.left || c.clip === FOOT.right), c && c.clip);
});

test('SoundSynth: every variant is finite, audible, unclipped and the same every load', () => {
  const a = synthAll(48000), b = synthAll(48000);
  for (const [k, n] of Object.entries(VARIANTS)) {
    const bank = a[`box_${k}`];
    assert.equal(bank.length, n, k);
    bank.forEach((x, i) => {
      let pk = 0;
      for (let j = 0; j < x.length; j++) { assert.ok(Number.isFinite(x[j]), k); pk = Math.max(pk, Math.abs(x[j])); }
      assert.ok(pk > 0.05 && pk <= 1, `${k}[${i}] peak ${pk}`);
      assert.deepEqual(x.subarray(0, 64), b[`box_${k}`][i].subarray(0, 64));
    });
  }
});

import { Input, fistFromJoints, JOINTS } from '../../src/xr/Input.js';

test('Input: a controller\'s fist is the grip position with the ray\'s rotation', () => {
  const grip = Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.2, 1.1, -0.3, 1]);
  const ray = Float32Array.from([1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0.25, 1.15, -0.4, 1]);
  const src = { handedness: 'right', gamepad: { buttons: [], axes: [] }, gripSpace: 'g', targetRaySpace: 'r' };
  const frame = { getPose: (sp) => ({ transform: { matrix: sp === 'g' ? grip : ray } }) };
  const I = new Input();
  I.update(/** @type {any} */ ({ inputSources: [src] }), /** @type {any} */ (frame), /** @type {any} */ ({}), DT);
  assert.ok(I.right.hasFist && I.right.fistFrom === 'controller');
  assert.deepEqual([...I.right.fist.subarray(0, 12)], [...ray.subarray(0, 12)]);
  assert.deepEqual([...I.right.fist.subarray(12, 15)].map((x) => +x.toFixed(4)), [0.2, 1.1, -0.3]);
});

test('Input: a tracked hand makes a fist frame (knuckles forward, back of the hand up), both hands', () => {
  // palm down, fingers toward -Z (forward); the thumb side is -X for the right hand, +X for the left
  const pose = (x, y, z) => ({ transform: { matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]) } });
  for (const left of [false, true]) {
    const s = left ? -1 : 1, P = Object.fromEntries(JOINTS.map((n) => [n, pose(0, 1, -0.05)]));
    Object.assign(P, { wrist: pose(0, 1, 0), 'middle-finger-phalanx-proximal': pose(0, 1, -0.09), 'index-finger-metacarpal': pose(-0.025 * s, 1, -0.03), 'pinky-finger-metacarpal': pose(0.03 * s, 1, -0.03) });
    const hand = { get: (n) => n };
    const frame = { getJointPose: (n) => P[n] };
    const I = new Input();
    I.update(/** @type {any} */ ({ inputSources: [{ handedness: left ? 'left' : 'right', hand, gamepad: null }] }), /** @type {any} */ (frame), /** @type {any} */ ({}), DT);
    const h = left ? I.left : I.right, f = h.fist;
    assert.ok(h.hasFist && h.fistFrom === 'hand' && h.hasJoints && I.hands === 1);
    assert.ok(f[10] > 0.99, 'Z = back toward the wrist (knuckles at -Z)');
    assert.ok(f[5] > 0.99, `Y = back of the hand, up (${left ? 'left' : 'right'})`);
    assert.ok(Math.abs(f[14] + 0.054) < 1e-6 && Math.abs(f[13] - 0.985) < 1e-6, 'centre in the fist, palm side');
  }
  assert.equal(JOINTS.length, 25);
  assert.ok(fistFromJoints);
});
