/**
 * A synthetic house shaped like the user's real Space Setup (docs/DEVICE_LOG.md):
 * 50 planes (2 five-point floors of 111 m² and 14.4 m², 16 walls, 6 doors,
 * 10 tables, 7 shelves, 3 beds, 2 couches, 2 ceilings, 2 wall art) and 25 meshes
 * (22 furniture volumes, a lamp, a plant, the global mesh). One floor polygon
 * covers six rooms split by interior walls; one room is a sealed closet; a
 * few labels are null; the whole house is yawed 17° in the reference space.
 *
 * Measures build time and raycasts in Node (desktop).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorldCore } from '../../src/world/WorldCore.js';
import { NAV_WALK } from '../../src/world/NavGrid.js';
import { userHouse } from './world.houses.js';

const F2 = 0.015;
const bigHouse = () => userHouse();

const now = () => performance.now();

test('111 m² multi-room house: layout, connectivity through doors, sealed closet', (t) => {
  const b = bigHouse();
  const snap = b.build();
  assert.equal(snap.planes.length, 50);
  assert.equal(snap.meshes.length, 25);
  const w = new WorldCore();
  const [px, pz] = b.toWorld(6.0, 2.8);
  w.build(snap, { x: px, z: pz });
  assert.equal(w.stats.floors, 2);
  assert.equal(w.stats.walls, 16);
  assert.equal(w.stats.doors, 6);
  assert.equal(w.stats.furniture, 24, '22 objects (planes merged into their volumes) + lamp + plant');
  assert.equal(w.layout.doors[5].walls, 2, 'the door between the floors cuts both edge walls');
  assert.ok(w.stats.shapes <= 80, `shapes ${w.stats.shapes}`);
  const g = w.nav;
  const at = (x, z) => { const [wx, wz] = b.toWorld(x, z); return g.index(wx, wz); };
  const rooms = { A: [2, 2.5], B: [3, 7.5], C: [5.5, 5.5], D: [6, 7], E: [11, 1.5], F: [10, 6.5], G: [13.5, 1.5] };
  const want = { A: 1, B: 2, C: 0, D: 1, E: 3, F: 2, G: 4 };
  for (const [name, [x, z]] of Object.entries(rooms)) {
    const i = at(x, z);
    assert.ok(g.flags[i] & NAV_WALK, `room ${name} walkable`);
    assert.ok(g.pathDist[i] < Infinity, `room ${name} reachable`);
    assert.equal(g.doors[i], want[name], `room ${name}: doors crossed`);
  }
  const closet = at(2, 9.25);
  assert.ok(g.flags[closet] & NAV_WALK);
  assert.equal(g.pathDist[closet], Infinity, 'the sealed closet is unreachable');
  assert.ok(Math.abs(w.floorY(...b.toWorld(13.5, 1.5)) - F2) < 1e-3, 'second floor height');
  t.diagnostic(`build ${w.stats.buildMs.toFixed(1)} ms (first build, cold JIT): ${g.w}×${g.h} = ${g.count} cells, ${g.walkableCount} walkable, ${w.stats.shapes} shapes`);

});

test('performance in Node: build and raycasts', (t) => {
  const b = bigHouse();
  const snap = b.build();
  const w = new WorldCore();
  const [px, pz] = b.toWorld(6.0, 2.8);
  for (let k = 0; k < 3; k++) w.build(snap, { x: px, z: pz }); // warm the JIT
  const t0 = now();
  const N = 10;
  for (let k = 0; k < N; k++) w.build(snap, { x: px, z: pz });
  const buildMs = (now() - t0) / N;

  const hit = { dist: 0, x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, kind: '', surface: '', enemy: -1, part: '' };
  let hits = 0;
  const R = 100000;
  const t1 = now();
  for (let i = 0; i < R; i++) {
    const a = i * 0.000631, e = ((i % 17) - 8) * 0.05;
    if (w.raycast(px, 1.5, pz, Math.cos(a), e, Math.sin(a), 30, hit)) hits++;
  }
  const rayUs = ((now() - t1) * 1000) / R;
  assert.equal(hits, R, 'every ray in a closed house hits something');

  t.diagnostic(`build ${buildMs.toFixed(2)} ms warm (${w.nav.count} cells); raycast ${rayUs.toFixed(2)} µs`);
  // Loose bounds (desktop Node), to catch regressions rather than to measure the Quest.
  assert.ok(buildMs < 150, `build ${buildMs} ms`);
  assert.ok(rayUs < 20, `raycast ${rayUs} µs`);
});
