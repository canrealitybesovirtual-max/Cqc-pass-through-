// v0.4.1: the user's real house (the v0.4 headset session's Space Setup snapshot v2, with its global mesh:
// tests/fixtures/house-v04-device.json) replayed in Node through the same build the headset ran.
// - The living room's floor is a 4-point rectangle that also covers the space behind its three doors (room "R6")
//   and a closed corner behind two of its walls ("R3"), where the real house has other walls: that space is
//   unscanned (NAV_HIDDEN).
// - Outer wall corners: the slabs met end to end, a 5 × 5 cm hole at every corner; outer wall ends now reach
//   6 cm past the plane's end.
// b0.1: the shooter's spawn, curtain and enemy-sight checks were removed with the enemies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hydrateSnapshot, normalizeSnapshot } from '../../src/world/Snapshot.js';
import { WorldCore } from '../../src/world/WorldCore.js';
import { scannedSideVote } from '../../src/world/Layout.js';
import { occluderExtents } from '../../src/world/Occluder.js';

const START = { x: -0.2256, z: 0.0093 }; // play.world.zone (the bedroom)

const snap = await hydrateSnapshot(normalizeSnapshot(JSON.parse(readFileSync(new URL('../fixtures/house-v04-device.json', import.meta.url), 'utf8'))));
const build = (roam = true) => {
  const w = new WorldCore({ roam });
  w.build(snap, START, { roam, mesh: true });
  w.finishBake();
  return w;
};
const W = build();

test('the recorded house builds as on the headset (walls, doors, floors, the mesh)', () => {
  const L = W.layout;
  assert.equal(L.walls.length, 20);
  assert.equal(L.walls.filter((w) => w.inferred).length, 4);
  assert.equal(L.doors.length, 6);
  assert.equal(L.mappedFloors, 2);
  assert.ok(W.stats.meshTris > 23000, `mesh ${W.stats.meshTris}`);
});

test('floor heights: the scanned floor decides; overlapping floor polygons give the smaller (the room\'s own) floor', () => {
  // the living room's plane at −1.510 (its scanned floor triangles agree within 1.5 cm); the bedroom room scan's plane
  // at −1.585 sat 6.7 cm under the scanned floor of its own hall (−1.518): moved there, pockets with it
  assert.ok(Math.abs(W.floorY(3.44, 7.96) + 1.51) < 0.005, `living room ${W.floorY(3.44, 7.96)}`);
  const fix = /** @type {any} */ (W.meshStats).floorFix;
  assert.equal(fix.length, 1);
  assert.equal(fix[0].floor, 1);
  assert.ok(Math.abs(fix[0].from + 1.585) < 0.001 && Math.abs(fix[0].to + 1.518) < 0.004 && fix[0].area > 2, JSON.stringify(fix));
  assert.ok(W.stats.notes.some((n) => /floor 1 moved 6\.\d cm/.test(n)));
  // the whole bedroom and its hall on one height (v0.4: half the bedroom was on the living room's −1.510, the rest
  // on −1.585: an enemy crossing the room rose 7.5 cm in mid-air)
  const ys = new Set();
  for (let x = -1.3; x <= 0.4; x += 0.1) for (let z = -1.3; z <= 1.4; z += 0.1) if (W.roomAt(x, z) === W.roomAt(START.x, START.z)) ys.add(W.floorY(x, z).toFixed(4));
  assert.equal(ys.size, 1, `bedroom floor heights: ${[...ys].join(' ')}`);
  assert.ok(Math.abs(Number([...ys][0]) + 1.518) < 0.004);
  assert.ok(Math.abs(W.floorY(1.19, 1.73) + 1.518) < 0.004, 'hall');
  assert.ok(Math.abs(W.floorY(-0.43, -2.59) + 1.518) < 0.004, 'the bedroom door pocket follows');
  // without the mesh (a synchronous build skips it) the planes stand, and the smaller polygon still wins in the bedroom
  const P = new WorldCore({ roam: true });
  P.build(snap, START, { roam: true, mesh: false });
  assert.ok(Math.abs(P.floorY(-0.2, 1.0) + 1.585) < 0.005 && Math.abs(P.floorY(-0.2, -1.0) + 1.585) < 0.005, 'one bedroom height');
});

test('space behind the real walls is unscanned (NAV_HIDDEN); the rooms the user walked are not', () => {
  for (const [x, z, name] of [[START.x, START.z, 'bedroom (start)'], [1.19, 1.73, 'hall'], [3.44, 7.96, 'living room'], [4.58, 10.9, 'living room, far end']]) {
    assert.equal(W.nav.isHidden(x, z), false, `${name} is scanned`);
    assert.ok(scannedSideVote(W.layout.walls, x, z) > 0, `${name}: the real walls face it`);
  }
  for (const [x, z, name] of [[-1.22, 4.5, 'behind the living room doors'], [6.38, 1.5, 'the closed corner'], [-0.43, -2.59, 'bedroom door pocket'], [5.1, 13.39, 'living room door pocket']]) {
    assert.equal(W.nav.isHidden(x, z), true, `${name} is hidden`);
  }
  assert.equal(W.stats.hiddenRooms, 2);
  assert.ok(W.stats.notes.some((n) => /behind the real walls/.test(n)), W.stats.notes.join(' | '));
  // the stationary build classifies the same way
  const S = build(false);
  assert.equal(S.nav.isHidden(-1.22, 4.5), true);
  assert.equal(S.nav.isHidden(3.44, 7.96), false);
});

test('outer wall corners are closed in the occluder (no slit where two walls meet)', () => {
  const L = W.layout, E = new Float64Array(6);
  const boxes = L.boxes.filter((b) => b.kind === 'wall').map((b) => { occluderExtents(b, E); return { b, e: Array.from(E) }; });
  /** does the segment p → q pass through any wall piece of the occluder? (slab test in each box frame) */
  const hits = (p, q) => boxes.some(({ b, e }) => {
    const tr = (v) => { const dx = v[0] - b.cx, dz = v[2] - b.cz; return [dx * b.c + dz * b.s, v[1], -dx * b.s + dz * b.c]; };
    const a = tr(p), c = tr(q), lo = [e[0], e[2], e[4]], hi = [e[1], e[3], e[5]];
    let t0 = 0, t1 = 1;
    for (let k = 0; k < 3; k++) {
      const d = c[k] - a[k];
      if (Math.abs(d) < 1e-12) { if (a[k] < lo[k] || a[k] > hi[k]) return false; continue; }
      let u = (lo[k] - a[k]) / d, v = (hi[k] - a[k]) / d;
      if (u > v) [u, v] = [v, u];
      t0 = Math.max(t0, u); t1 = Math.min(t1, v);
      if (t0 > t1) return false;
    }
    return true;
  });
  const real = L.walls.filter((w) => !w.inferred);
  let corners = 0;
  for (const a of real) {
    for (const b of real) {
      if (a.id >= b.id || Math.abs(a.tx * b.tx + a.tz * b.tz) > 0.7) continue; // corners only (not collinear pieces)
      for (const [px, pz] of [[a.ax, a.az], [a.bx, a.bz]]) {
        if (Math.hypot(px - b.ax, pz - b.az) > 0.12 && Math.hypot(px - b.bx, pz - b.bz) > 0.12) continue;
        corners++;
        // through the corner from in front of both faces to behind both: the walls are in the way, so is the occluder
        let bx = a.nx + b.nx, bz = a.nz + b.nz;
        const bl = Math.hypot(bx, bz);
        bx /= bl; bz /= bl;
        for (const y of [Math.max(a.y0, b.y0) + 0.5, Math.max(a.y0, b.y0) + 1.5]) {
          for (const off of [-0.03, -0.015, 0, 0.015, 0.03]) {
            const ox = -bz * off, oz = bx * off;
            const p = [px + bx * 0.7 + ox, y, pz + bz * 0.7 + oz], q = [px - bx * 0.7 + ox, y, pz - bz * 0.7 + oz];
            assert.ok(hits(p, q), `corner of walls ${a.id}/${b.id} at (${px.toFixed(2)}, ${pz.toFixed(2)}), height ${y.toFixed(2)}, offset ${off}`);
          }
        }
      }
    }
  }
  assert.ok(corners >= 8, `corners checked: ${corners}`);
});

test('a house closed by real walls has no unscanned room, whichever way its interior wall planes face', async () => {
  const { userHouse } = await import('./world.houses.js');
  for (const outward of [false, true]) {
    const b = userHouse({ outward });
    const w = new WorldCore({ roam: true });
    const [px, pz] = b.toWorld(6.0, 2.8);
    w.build(b.build(), { x: px, z: pz });
    assert.equal(w.stats.hiddenRooms, 0, `outward ${outward}`);
  }
  const fx = new WorldCore({ roam: true });
  fx.build(JSON.parse(readFileSync(new URL('../fixtures/house.json', import.meta.url), 'utf8')), { x: 0, z: 0 });
  assert.equal(fx.stats.hiddenRooms, 0);
});
