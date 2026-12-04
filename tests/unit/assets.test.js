// Assets: pure helpers of src/core/Assets.js and the baked files in assets/
// (the manifest against the contract).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  validateManifest, planLoad, soundBuffers, ProgressTracker, fetchBytes, runLimited,
} from '../../src/core/Assets.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const assetsDir = join(root, 'assets');
const manifest = JSON.parse(readFileSync(join(assetsDir, 'manifest.json'), 'utf8'));

test('the manifest matches the contract (b0.2: the boxer and his data file, sizes exact)', () => {
  assert.deepEqual(validateManifest(manifest), []);
  assert.deepEqual(Object.keys(manifest.models), ['boxer']);
  assert.deepEqual(Object.keys(manifest.data), ['boxer_gore']);
  for (const f of [...Object.values(manifest.models), ...Object.values(manifest.data)]) assert.equal(manifest.bytes[f], statSync(join(assetsDir, f)).size, f);
  assert.ok(validateManifest({ ...manifest, data: { x: '' } }).some((e) => e.includes('data.x')));
});

test('validateManifest reports missing pieces', () => {
  const bad = { version: 1, models: { ring: '' }, sounds: { step: [] } };
  const errs = validateManifest(bad);
  assert.ok(errs.some((e) => e.includes('models.ring')));
  assert.ok(errs.some((e) => e.includes('sounds.step')));
  assert.ok(validateManifest({ version: 2, models: [], sounds: {} }).length === 2);
  assert.deepEqual(validateManifest(null), ['manifest is not an object']);
});

test('every listed file exists', () => {
  for (const f of [...Object.values(manifest.models), ...Object.values(manifest.data || {}), ...Object.values(manifest.sounds).flat()]) assert.ok(statSync(join(assetsDir, f)).size > 0, f);
});

test('planLoad fetches each model and each sound file once and sums the bytes', () => {
  const m = { version: 1, models: { ring: 'models/ring.glb' }, sounds: { hit: ['a.mp3', 'b.mp3'], hitLoud: ['b.mp3'] }, bytes: { 'models/ring.glb': 1000, 'a.mp3': 10, 'b.mp3': 20 } };
  const plan = planLoad(m);
  assert.deepEqual(plan.models.map((x) => x.id), ['ring']);
  assert.equal(plan.sounds.length, 2, 'b.mp3 once');
  assert.equal(plan.totalBytes, 1030);
  assert.deepEqual(plan.soundKeys.hitLoud, ['b.mp3']);
  assert.equal(planLoad(manifest).totalBytes, Object.values(manifest.bytes).reduce((a, b) => a + b, 0));
});

test('soundBuffers gives every use after the first its own copy', () => {
  const a = new Uint8Array([1, 2, 3]).buffer, b = new Uint8Array([4]).buffer;
  const out = soundBuffers({ x: ['a', 'b'], y: ['a'] }, new Map([['a', a], ['b', b]]));
  assert.equal(out.x[0], a);
  assert.notEqual(out.y[0], a);
  assert.deepEqual([...new Uint8Array(out.y[0])], [1, 2, 3]);
  assert.throws(() => soundBuffers({ z: ['missing'] }, new Map()), /missing/);
});

test('ProgressTracker is monotonic and reaches 1', () => {
  const seen = [];
  const p = new ProgressTracker(100, 2, (f, l) => seen.push([f, l]));
  p.bytes(60, 'a'); p.bytes(-20, 'retry'); p.bytes(60, 'a'); p.step('parse 1'); p.step('parse 2'); p.emit('done');
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i][0] >= seen[i - 1][0]);
  assert.equal(seen.at(-1)[0], 1);
});

test('fetchBytes streams chunks, retries 5xx and fails fast on 404', async () => {
  const body = (chunks) => new Response(new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(new Uint8Array(x)); c.close(); } }));
  let n = 0;
  const flaky = async () => (n++ === 0 ? new Response('busy', { status: 503 }) : body([[1, 2], [3]]));
  let counted = 0;
  const buf = await fetchBytes('x', (k) => { counted += k; }, { fetch: flaky });
  assert.deepEqual([...new Uint8Array(buf)], [1, 2, 3]);
  assert.equal(counted, 3);
  let calls = 0;
  await assert.rejects(fetchBytes('missing', () => {}, { fetch: async () => { calls++; return new Response('no', { status: 404 }); } }), /404/);
  assert.equal(calls, 1);
});

test('runLimited keeps at most `limit` jobs in flight and keeps order', async () => {
  let live = 0, peak = 0;
  const jobs = Array.from({ length: 10 }, (_, i) => async () => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 2)); live--; return i; });
  assert.deepEqual(await runLimited(jobs, 3), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(peak <= 3);
});
