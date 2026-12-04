// PlayKit's session steps on a stub kit (the real methods, fake collaborators): the post-build frame, the
// warm → ready / scan hand-off, the walkthrough scan (card, tint, the finishing hold, the save, the build from the
// scan), the silent learner's window (every LEARN_APPLY_MS once ready: save; a changed result is built in), the
// card lines per step and the exit hold (b0.1: the shooter's watch, waves and enemies are gone).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

const threeUrl = new URL('../../vendor/three/three.module.js', import.meta.url).href;
const addons = new URL('../../vendor/three/addons/', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(
  `export async function resolve(s, c, next) { if (s === 'three') return { url: ${JSON.stringify(threeUrl)}, shortCircuit: true };
   if (s.startsWith('three/addons/')) return { url: ${JSON.stringify(addons)} + s.slice(13), shortCircuit: true }; return next(s, c); }`,
));
globalThis.document = /** @type {any} */ ({ createElement: () => ({ width: 1, height: 1, getContext: () => new Proxy({}, {
  get: (t, k) => (k === 'measureText' ? (s) => ({ width: s.length * 10 }) : k in t ? t[k] : () => ({ addColorStop() {} })), set: (t, k, v) => { t[k] = v; return true; } }) }) });

const { PlayKit, STEP, SCAN_LINES, SCAN_HOLD_S, LEARN_APPLY_MS, EXIT_HOLD_S } = await import('../../src/app/Play.js');

function stub() {
  const calls = [];
  const hand = () => ({ triggerHeld: false, triggerUp: false, b: false, source: { gamepad: { hapticActuators: [{ pulse: () => calls.push(['haptic']) }] } } });
  const k = Object.create(PlayKit.prototype);
  Object.assign(k, {
    step: STEP.IDLE, t0: 0, perf: null, rec: { play: {} }, snapshot: { planes: [], meshes: [] }, roam: true, readyAtMs: -1, runStarted: false,
    post: { stage: 0, next: STEP.WARM, kind: '', lines: null }, learnAt: 0, yHeldS: 0, exitAsked: false,
    session: { end: () => { calls.push(['end']); return Promise.resolve(); } },
    scanS: { on: false, t0: 0, cardUp: false, hold: 0, finishing: false, finishAt: 0, finishSeq: 0, seenSeq: -1, ms: 0, rooms: 0, coverage: 0 },
    scanWanted: false, scanDone: false, learnBuilds: [], appliedKey: '',
    _bq: { active: false, done: false, ok: false, kind: '', seq: 0, t0: 0, frames: 0, worldMaxMs: 0, sysMaxMs: 0, waitMs: 0 }, _buildSeq: 0,
    ctx: { input: { left: hand(), right: hand() } }, player: { valid: true, head: { x: 1, y: 1.6, z: 2 } },
    world: { busy: false, snapshot: { planes: [], meshes: [] }, start: { x: 0, z: 0 }, floorY: () => 0, bakeBudgetMs: 0, stats: { workerMs: 0, workerBuilds: 0, applyFrames: 0, applyMaxMs: 0, applyPhaseMs: {} },
      buildAsync: (s) => { calls.push(['build', s]); return Promise.resolve(true); } },
    builder: null,
    scanTint: { shown: false, show(on) { this.shown = on; }, update() {} },
    learner: { result: null, resultSeq: 0, state: 'open', scanning: false, setScanning(on) { this.scanning = on; }, analyzeNow() { calls.push(['analyze']); return true; },
      save: (r) => { calls.push(['save', r]); return true; }, overlay: () => null, report: () => ({ result: null }) },
  });
  return { k, calls };
}

test('post-build: one frame, then the next step; the card stays up until the house is ready', () => {
  const { k } = stub();
  k.postStart(STEP.WARM, 'capture');
  assert.equal(k.step, STEP.POST);
  assert.ok(k.panelLines().includes('Reading your room…'));
  k.postStep();
  assert.equal(k.step, STEP.POST);
  k.postStep();
  assert.equal(k.step, STEP.WARM);
  assert.ok(k.panelLines(), 'the card during the warm draw');
  // a learned rebuild once ready: no card at all, back to PLAY
  const s2 = stub();
  s2.k.postStart(STEP.PLAY, 'learn');
  assert.equal(s2.k.panelLines(), null);
  while (s2.k.step === STEP.POST) s2.k.postStep();
  assert.equal(s2.k.step, STEP.PLAY);
});

test('ready: nothing in the view, the learner window armed, the record says so', () => {
  const { k } = stub();
  k.ready(5000);
  assert.equal(k.step, STEP.PLAY);
  assert.equal(k.panelLines(), null);
  assert.equal(k.learnAt, 5000 + LEARN_APPLY_MS);
  assert.equal(k.rec.play.step, 'ready');
  assert.equal(k.playing, true);
});

test('scan: a card, then only the tint; a 1.5 s hold finishes (haptic tick), saves, builds from the scan', async () => {
  const { k, calls } = stub();
  let t = 1000;
  k.scanBegin(t);
  assert.equal(k.step, STEP.SCAN);
  assert.equal(k.panelLines(), SCAN_LINES);
  assert.ok(k.scanTint.shown && k.learner.scanning);
  // the card drops on a trigger release after 1 s
  k.ctx.input.left.triggerUp = true; t += 1200; k.scanStep(1 / 72, t); k.ctx.input.left.triggerUp = false;
  assert.equal(k.panelLines(), null, 'nothing in the view while scanning');
  k.learner.result = { rooms: 3, coverage: 0.4, key: 'k1' }; k.learner.resultSeq = 1;
  k.scanStep(1 / 72, t += 14);
  assert.deepEqual([k.scanS.rooms, k.scanS.coverage], [3, 0.4]);
  // hold the trigger
  k.ctx.input.right.triggerHeld = true;
  for (let f = 0; f < Math.ceil(SCAN_HOLD_S * 72) + 2; f++) k.scanStep(1 / 72, t += 1000 / 72);
  assert.ok(k.scanS.finishing && calls.some((c) => c[0] === 'analyze') && calls.some((c) => c[0] === 'haptic'));
  k.ctx.input.right.triggerHeld = false;
  k.learner.resultSeq = 2; // the final result came in
  k.scanStep(1 / 72, t += 14);
  assert.ok(k.scanDone && !k.scanTint.shown && !k.learner.scanning);
  assert.deepEqual(calls.filter((c) => c[0] === 'save').map((c) => c[1]), ['scan']);
  assert.equal(k.step, STEP.BUILD);
  assert.equal(k._bq.kind, 'scan');
  assert.equal(k.appliedKey, 'k1');
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.some((c) => c[0] === 'build'));
});

test('silent learner: every LEARN_APPLY_MS once ready it saves; a changed result is built in, the same one is not', async () => {
  const { k, calls } = stub();
  k.ready(0);
  k.learner.result = { key: 'k2' };
  k.appliedKey = 'k1';
  k.learnStep(LEARN_APPLY_MS - 1);
  assert.deepEqual(calls, [], 'not yet');
  k.learnStep(LEARN_APPLY_MS);
  assert.deepEqual(calls.map((c) => c[0]), ['save', 'build']);
  assert.ok(k._bq.active && k._bq.kind === 'learn' && k.appliedKey === 'k2');
  await new Promise((r) => setTimeout(r, 0));
  k.learnStep(LEARN_APPLY_MS + 100);
  assert.equal(k.step, STEP.POST);
  assert.equal(k.learnBuilds.length, 1);
  assert.equal(k.panelLines(), null, 'silent');
  while (k.step === STEP.POST) k.postStep();
  assert.equal(k.step, STEP.PLAY);
  // the same result again: a save, nothing to build
  const n = calls.filter((c) => c[0] === 'build').length;
  k.learnStep(3 * LEARN_APPLY_MS);
  assert.equal(calls.filter((c) => c[0] === 'build').length, n);
  assert.equal(calls.filter((c) => c[0] === 'save').length, 2);
});

test('exit: Y held 2 s ends the session from a timeout (once); a shorter hold does nothing', async () => {
  const { k, calls } = stub();
  const c = k.ctx;
  c.input.left.b = true;
  for (let f = 0; f < Math.floor((EXIT_HOLD_S - 0.1) * 72); f++) k.uiUpdate(1 / 72, f * 14, null, c);
  c.input.left.b = false;
  k.uiUpdate(1 / 72, 0, null, c);
  assert.equal(k.exitAsked, false);
  c.input.left.b = true;
  for (let f = 0; f < Math.ceil(EXIT_HOLD_S * 72) + 5; f++) k.uiUpdate(1 / 72, f * 14, null, c);
  assert.equal(k.exitAsked, true);
  assert.equal(k.rec.play.exit, 'holdY');
  assert.deepEqual(calls, [], 'not inside the frame');
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.map((x) => x[0]), ['end']);
});
