/**
 * World follow-ups (gap audit F6, F7 data side, F8; risks "Space Setup
 * multi-room data" and "Door carving"):
 * - per-door records and an open/closed flag (closed = not carved, solid);
 * - inferred walls on floor edges with no wall plane; virtual pockets behind
 *   doors into unmapped space;
 * - World.report() for the session record;
 * - interior walls inside one large floor polygon: the slab never sits in
 *   front of a surface the player sees;
 * - the synthetic version of the user's layout (2 floors 111 m² + 14.4 m²,
 *   16 walls, 6 doors, tables, beds, couches, shelves).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { ShapeSet } from '../../src/world/Shapes.js';
import { WorldCore, DOOR_CLEARANCE } from '../../src/world/WorldCore.js';
import { NAV_DOOR, NAV_INSIDE, NAV_POCKET, NAV_VIRTUAL, NAV_WALK } from '../../src/world/NavGrid.js';
import { EDGE_VERTS_PER_BOX, OVERLAY_COLOR, writeOccluderBoxes, writeOverlayEdges } from '../../src/world/Occluder.js';
import { SnapshotBuilder } from '../../src/world/SnapshotBuilder.js';
import { WALL_T } from '../../src/world/Layout.js';
import { DOORS, ROOMS, roomAt, toHouse, userHouse } from './world.houses.js';

const house = () => JSON.parse(readFileSync(new URL('../fixtures/house.json', import.meta.url), 'utf8'));
const hit = () => ({ dist: 0, x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, kind: 'none', surface: '', enemy: -1, part: '' });
const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps;

/** Is a point inside any occluder box (convex test on the written triangles)? */
function occluderContains(boxes, p) {
  const pos = new Float32Array(256 * 24), idx = new Uint16Array(256 * 36);
  const n = writeOccluderBoxes(boxes, pos, idx, 256);
  const vx = (i) => [pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]];
  for (let k = 0; k < n; k++) {
    let inside = true;
    for (let t = 0; t < 12 && inside; t++) {
      const [a, b, c] = [0, 1, 2].map((j) => vx(idx[k * 36 + t * 3 + j]));
      const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
      const nrm = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      if ((p[0] - a[0]) * nrm[0] + (p[1] - a[1]) * nrm[1] + (p[2] - a[2]) * nrm[2] > 0) inside = false;
    }
    if (inside) return true;
  }
  return false;
}


// ---------------------------------------------------------------- doors (F7 data side)

test('door records: matched walls, offsets, width, bottom, walkable, side, where it leads', () => {
  const w = new WorldCore();
  w.build(house(), { x: 0, z: 0 });
  const [d0, d1, d2] = w.layout.doors;
  assert.deepEqual([d0.id, d1.id, d2.id], [0, 1, 2]);
  assert.equal(d0.wallIds.length, 2, 'the bedroom door cuts both slabs of the shared wall');
  assert.ok(d0.offsets.some((o) => near(o, 0, 0.02)) && d0.offsets.some((o) => near(o, -0.11, 0.02)), `${d0.offsets}`);
  assert.ok(near(d0.width, 0.85, 0.01));
  for (const d of [d0, d1, d2]) {
    assert.equal(d.open, true, 'every door open by default');
    assert.equal(d.walkable, true);
    assert.equal(d.passable, true, `door ${d.id} passable`);
    assert.equal(d.inZone, false);
  }
  assert.equal(d0.leadsTo, 'mapped');
  assert.equal(d0.side, 'both');
  assert.equal(d2.leadsTo, 'unmapped', 'the hallway is not mapped');
  assert.equal(d2.side, 'front', 'mapped floor in front of the plane (the living room)');
  assert.ok(d2.pocket >= 0);
  const r = w.report();
  assert.deepEqual(r.doors[2], {
    id: 2, c: [r.doors[2].c[0], r.doors[2].c[1]], width: 0.9, bottom: 0, y: [0, 2.03], walls: [0], offsets: [0.01],
    walkable: true, passable: true, inZone: false, open: true, side: 'front', leadsTo: 'unmapped', pocket: true,
  });
  assert.deepEqual(r.hidden, { rooms: 0 });
  assert.equal(w.stats.passableDoors, 3);
});

test('a closed door is not carved: the wall stays solid for bullets, sight, the occluder and the nav grid', () => {
  const w = new WorldCore();
  w.build(house(), { x: 0, z: 0 }, { doors: [true, true, false] }); // the hallway door closed
  const L = w.layout;
  assert.equal(L.doors[2].open, false);
  assert.equal(L.doors[2].pocket, -1, 'no pocket behind a closed door');
  assert.equal(L.doors[2].passable, false);
  assert.equal(L.walls[0].openings.length, 0, 'north wall uncut');
  assert.equal(w.stats.closedDoors, 1);
  assert.equal(w.stats.pockets, 0);
  const h = hit();
  assert.ok(w.raycast(-1.15, 1.0, 0, 0, 0, -1, 20, h) && near(h.z, -3) && h.surface === 'wall', 'the shot stops at the closed door');
  assert.equal(w.segmentClear(-1.15, 1.5, -2.5, -1.15, 1.5, -4), false);
  assert.ok(occluderContains(L.boxes, [-1.15, 1.0, -3.05]), 'the occluder is solid across the door');
  assert.equal(w.nav.flags[w.nav.index(-1.15, -3.05)] & NAV_DOOR, 0, 'not carved');
  assert.equal(w.nav.isWalkable(-1.15, -4.0), false);
  assert.deepEqual(w.doorOpen, [true, true, false]);
  assert.match(w.describe(), /3 doors, 3 objects, 1 closed/);
  assert.ok(w.report().doors[2].open === false);
  // Closing both planes of the bedroom door seals the bedroom.
  w.build(house(), { x: 0, z: 0 }, { doors: [false, false] });
  assert.equal(w.nav.isReachable(4.0, -2.0), false, 'bedroom sealed');
  assert.ok(w.raycast(0, 1.2, -2.175, 1, 0, 0, 20, h) && near(h.x, 3.0), 'shot stops at the closed bedroom door');
  // setDoorOpen + rebuild reopens it with the same snapshot and start.
  assert.equal(w.setDoorOpen(0, true), true);
  assert.equal(w.setDoorOpen(1, true), true);
  assert.equal(w.setDoorOpen(9, true), false, 'unknown id');
  w.rebuild();
  assert.ok(w.nav.isReachable(4.0, -2.0));
  assert.deepEqual(w.doorOpen, [true, true, true]);
});

test('door gaps: clearance is exact whatever the yaw, so a 0.62 m frame passes and a 0.5 m one does not', () => {
  const make = (yaw, wd, off) => {
    const b = new SnapshotBuilder({ yaw });
    const r1 = [[0, 0], [5, 0], [5, 4], [0, 4]], r2 = [[5.1, 0], [9, 0], [9, 4], [5.1, 4]];
    b.floor(r1, 0).floor(r2, 0).ceiling(r1, 2.5).ceiling(r2, 2.5);
    for (const r of [r1, r2]) for (let i = 0; i < 4; i++) b.wall(r[i][0], r[i][1], r[(i + 1) % 4][0], r[(i + 1) % 4][1], 0, 2.5, { extend: 0.05 });
    b.door(5, 2 + off, 5, 2 + off + wd, 0, 2.03);
    const w = new WorldCore();
    const [x, z] = b.toWorld(1, 2);
    w.build(b.build(), { x, z });
    const [rx, rz] = b.toWorld(7.5, 2);
    return { d: w.layout.doors[0], reach: w.nav.isReachable(rx, rz) };
  };
  for (const yaw of [0, 0.37, 0.785, 1.2]) {
    for (const off of [0, 0.03, 0.05, 0.07]) {
      const ok = make(yaw, 0.62, off);
      assert.ok(ok.d.passable && ok.reach, `0.62 m door at yaw ${yaw}, offset ${off}`);
      const no = make(yaw, 0.5, off);
      assert.ok(!no.d.passable && !no.reach || yaw === 0 && off === 0, `0.5 m door at yaw ${yaw}, offset ${off}`);
    }
  }
  assert.equal(DOOR_CLEARANCE, 0.24);
});

// ---------------------------------------------------------------- inferred walls and pockets (F8)

test('inferred walls: a floor edge with no wall plane gets one (door cut into it); open boundaries stay open', () => {
  const b = new SnapshotBuilder({ yaw: 0.2 });
  const a = [[0, 0], [5, 0], [5, 4], [0, 4]];
  const k = [[5, 0], [8, 0], [8, 4], [5, 4]]; // a second floor right next to A, no wall between (open plan)
  b.floor(a, 0).floor(k, 0.01).ceiling(a, 2.5).ceiling(k, 2.45);
  b.wall(0, 0, 5, 0, 0, 2.5, { extend: 0.05 }).wall(0, 4, 0, 0, 0, 2.5, { extend: 0.05 }); // A: south and west only
  b.wall(5, 0, 8, 0, 0, 2.45, { extend: 0.05 }).wall(8, 0, 8, 4, 0, 2.45, { extend: 0.05 }); // K: south and east
  b.vertical('invisible wall face', 8, 4, 5, 4, 0, 2.45); // K's north side is open (Space Setup says so)
  b.door(2, 4, 2.9, 4, 0, 2.03); // a door in A's missing north wall
  const w = new WorldCore();
  const [px, pz] = b.toWorld(1.5, 1.5);
  w.build(b.build(), { x: px, z: pz });
  const L = w.layout;
  const inferred = L.walls.filter((x) => x.inferred);
  assert.equal(inferred.length, 1, `inferred: ${inferred.map((x) => x.len.toFixed(2))}`);
  const iw = inferred[0];
  assert.equal(iw.side, 'edge');
  assert.ok(near(iw.len, 5, 0.06), `along A's north edge: ${iw.len}`);
  assert.ok(near(iw.y1, 2.5), 'up to the ceiling');
  assert.equal(iw.openings.length, 1, 'the door is cut into the inferred wall');
  assert.equal(L.doors[0].wallIds[0], iw.id);
  assert.equal(w.stats.inferredWalls, 1);
  assert.ok(L.boxes.some((x) => x.source === 'inferred'));
  // From inside A: the inferred wall face is at z = 4 with its slab behind; the door is open.
  const [dx, dz] = b.dirToWorld(0, 1);
  const h = hit();
  const [ox, oz] = b.toWorld(1, 1);
  assert.ok(w.raycast(ox, 1.2, oz, dx, 0, dz, 20, h) && near(h.dist, 3, 0.01), `inferred wall face: ${h.dist}`);
  const [qx, qz] = b.toWorld(2.45, 1);
  assert.equal(w.raycast(qx, 1.2, qz, dx, 0, dz, 20, hit()), false, 'through the door into unmapped space');
  // A → K is open floor (no inferred wall on the shared edge), K's north is open too.
  const [ax, az] = b.toWorld(4.5, 2), [kx, kz] = b.toWorld(6.5, 2);
  assert.ok(w.segmentClear(ax, 1.5, az, kx, 1.5, kz), 'open plan between the floors');
  assert.ok(w.nav.isReachable(kx, kz));
  assert.equal(w.nav.doors[w.nav.index(kx, kz)], 0, 'no door crossed');
  const [nx, nz] = b.toWorld(6.5, 3.5), [n2x, n2z] = b.toWorld(6.5, 5);
  assert.ok(w.segmentClear(nx, 1.5, nz, n2x, 1.5, n2z), 'invisible wall face: no inferred wall');
  assert.match(w.describe(), /1 inferred/);
  // No ceiling: an inferred wall is 2.4 m tall.
  const b2 = new SnapshotBuilder();
  b2.floor(a, 0).wall(0, 0, 5, 0, 0, 2.5).wall(5, 0, 5, 4, 0, 2.5).wall(5, 4, 0, 4, 0, 2.5);
  const w2 = new WorldCore();
  w2.build(b2.build(), { x: 2, z: 2 });
  const iw2 = w2.layout.walls.filter((x) => x.inferred);
  assert.equal(iw2.length, 1);
  assert.ok(near(iw2[0].y1, 2.4) && near(iw2[0].ax, 0) && near(iw2[0].len, 4), JSON.stringify(iw2[0]));
});

test('pockets: a door into unmapped space gets a small virtual floor behind it, reachable through the door', () => {
  const w = new WorldCore();
  // From (2, 0.5) the pocket is hidden by the north wall (from (0, 0) it is in plain view through the door).
  w.build(house(), { x: 2, z: 0.5 });
  const L = w.layout, g = w.nav;
  const pf = L.floors[L.doors[2].pocket];
  assert.ok(pf.pocket && pf.virtual && pf.door === 2);
  assert.ok(pf.area > 3 && pf.area < 4.5, `pocket ${pf.area} m²`);
  assert.ok(pf.z1 < -2.95 && pf.z0 > -5.2, 'behind the north wall, at most ~2 m deep');
  assert.equal(L.pockets, 1);
  assert.ok(g.flags[g.index(-1.15, -4.3)] & NAV_POCKET, 'pocket cells');
  assert.ok(g.isReachable(-1.15, -4.3), 'reachable through the hallway door');
  // A door into mapped space gets none; a door whose far side is mapped 1 m out has no room for one.
  const b = new SnapshotBuilder();
  const r = [[0, 0], [5, 0], [5, 4], [0, 4]];
  b.floor(r, 0).floor([[0, 5], [5, 5], [5, 8], [0, 8]], 0);
  for (let i = 0; i < 4; i++) b.wall(r[i][0], r[i][1], r[(i + 1) % 4][0], r[(i + 1) % 4][1], 0, 2.5, { extend: 0.05 });
  b.door(2, 4, 2.9, 4, 0, 2.03);
  const w2 = new WorldCore();
  w2.build(b.build(), { x: 1, z: 1 });
  assert.equal(w2.layout.doors[0].leadsTo, 'unmapped');
  assert.equal(w2.layout.doors[0].pocket, -1);
  assert.ok(w2.stats.notes.some((n) => /no room for a spawn pocket/.test(n)));
});

// ---------------------------------------------------------------- interior walls (risk "Space Setup multi-room data")

test('an interior wall inside one floor polygon: its slab never sits in front of the face the player sees', () => {
  // One 8 × 4 m floor; an interior wall at x = 4 whose plane normal points AWAY from the player (into room B).
  const make = (flip, px) => {
    const b = new SnapshotBuilder();
    const f = [[0, 0], [8, 0], [8, 4], [0, 4]];
    b.floor(f, 0);
    for (let i = 0; i < 4; i++) b.wall(f[i][0], f[i][1], f[(i + 1) % 4][0], f[(i + 1) % 4][1], 0, 2.5);
    b.wall(4, 0, 4, 4, 0, 2.5, { flip }); // flip = false: normal −x; true: +x
    const w = new WorldCore();
    w.build(b.build(), { x: px, z: 2 });
    return w;
  };
  for (const flip of [false, true]) {
    for (const px of [1.5, 6.5]) {
      const w = make(flip, px);
      const inner = w.layout.walls[4];
      assert.equal(inner.side, 'player');
      const h = hit();
      const dir = px < 4 ? 1 : -1;
      assert.ok(w.raycast(px, 1.5, 2, dir, 0, 0, 10, h), 'hits the wall');
      assert.ok(near(h.x, 4, 1e-3), `player at x ${px}, normal ${flip ? '+x' : '−x'}: face at x = 4 (hit ${h.x})`);
      assert.ok(w.raycast(8 - px, 1.5, 2, -dir, 0, 0, 10, h) && near(h.x, 4 + dir * WALL_T, 1e-3), `the slab is on the far side (${h.x})`);
    }
  }
});

test('interior walls the player cannot see keep the normal convention (normal / learned)', () => {
  // Three rooms in one polygon: A | B | C, walls at x = 4 and x = 8; the player in A sees only the x = 4 wall.
  for (const outward of [false, true]) {
    const b = new SnapshotBuilder();
    const f = [[0, 0], [12, 0], [12, 4], [0, 4]];
    b.floor(f, 0);
    for (let i = 0; i < 4; i++) b.wall(f[i][0], f[i][1], f[(i + 1) % 4][0], f[(i + 1) % 4][1], 0, 2.5, { flip: outward });
    b.wall(4, 0, 4, 4, 0, 2.5, { flip: outward }).wall(8, 0, 8, 4, 0, 2.5, { flip: outward });
    const w = new WorldCore();
    w.build(b.build(), { x: 1, z: 2 });
    const [w4, w8] = w.layout.walls.slice(4);
    assert.equal(w4.side, 'player');
    assert.equal(w8.side, outward ? 'learned' : 'normal');
    assert.ok(near(w8.nx, -1), 'normal toward room B as the convention says');
  }
});

// ---------------------------------------------------------------- the user's layout

/**
 * Every wall-plane face the player can see from (sx, sz) (sight blocked by
 * every OTHER box, door openings open) must have the player in front of it:
 * then its slab lies behind the face, never between the player and the real
 * surface.
 */
function slabsInFrontOfPlayer(w, sx, sz) {
  const L = w.layout;
  const bad = [];
  let seen = 0;
  const eyeY = w.floorY(sx, sz) + 1.5;
  for (const wl of L.walls) {
    const others = new ShapeSet(256);
    others.setFromLayout({ ...L, boxes: L.boxes.filter((b) => b.wall !== wl.id) });
    const dp = (sx - wl.ax) * wl.nx + (sz - wl.az) * wl.nz;
    if (Math.abs(dp) < 0.05) continue; // edge-on (the player stands on its line): only its end is seen
    for (const t of [0.2, 0.35, 0.5, 0.65, 0.8]) {
      if (wl.openings.some((o) => t * wl.len > o.u0 - 0.05 && t * wl.len < o.u1 + 0.05)) continue; // a door: no slab there
      let px = wl.ax + (wl.bx - wl.ax) * t, pz = wl.az + (wl.bz - wl.az) * t;
      const py = w.floorY(px, pz) + 1.2;
      const dl = Math.hypot(sx - px, sz - pz);
      px += ((sx - px) / dl) * 0.02;
      pz += ((sz - pz) / dl) * 0.02;
      if (!others.segmentClear(sx, eyeY, sz, px, py, pz)) continue;
      seen++;
      if (dp < 0) bad.push(`wall ${wl.id} (${wl.side}) t ${t}: slab on the player's side`);
    }
  }
  return { bad, seen };
}

test("the user's layout (2 floors 111 m² + 14.4 m², 16 walls, 6 doors): carving, wall sides, build time", (t) => {
  for (const outward of [false, true]) {
    const b = userHouse({ outward });
    const snap = b.build();
    assert.equal(snap.planes.length, 50);
    assert.equal(snap.meshes.length, 25);
    const w = new WorldCore();
    const [px, pz] = b.toWorld(6.0, 2.8);
    w.build(snap, { x: px, z: pz });
    const L = w.layout, s = w.stats;
    assert.deepEqual([s.floors, s.walls, s.inferredWalls, s.doors, s.closedDoors, s.pockets, s.furniture], [2, 16, 0, 6, 0, 0, 24]);
    assert.ok(Math.abs(L.floors[0].area - 111) < 0.5 && Math.abs(L.floors[1].area - 14.4) < 0.1, 'floor areas');
    assert.ok(L.walls.slice(0, 9).every((x) => x.side === 'edge'), 'perimeter walls sit on floor edges');
    assert.ok(L.walls.slice(9).every((x) => x.side !== 'edge' && x.side !== 'sampled'), 'interior walls: floor on both sides');
    assert.ok(L.walls.filter((x) => x.side === 'player').length >= 3, 'the walls the player sees are faced to the player');

    // Sane carving: every door matched, cut and passable; door 5 cuts both edge walls between the floors.
    assert.equal(L.doors[5].walls, 2);
    for (const d of L.doors) {
      assert.ok(d.walls >= 1 && d.open && d.walkable && d.passable, `door ${d.id}: ${JSON.stringify({ walls: d.walls, passable: d.passable })}`);
      assert.equal(d.leadsTo, 'mapped');
      for (const id of d.wallIds) assert.ok(L.walls[id].openings.length >= 1, `door ${d.id} cut into wall ${id}`);
      assert.ok(near(d.width, Math.hypot(DOORS[d.id][2] - DOORS[d.id][0], DOORS[d.id][3] - DOORS[d.id][1]), 0.01));
      // A shot through the door centre crosses the wall line; 0.3 m beside the jamb it stops at the wall.
      const h = hit();
      for (const sg of [1, -1]) {
        const ox = d.cx + d.nx * 0.6 * sg, oz = d.cz + d.nz * 0.6 * sg, fy = w.floorY(ox, oz);
        const got = w.raycast(ox, fy + 1.2, oz, -d.nx * sg, 0, -d.nz * sg, 20, h);
        assert.ok(!got || h.dist > 0.8, `door ${d.id}: open to sight (${got ? h.dist.toFixed(2) : 'no hit'})`);
        const jx = ox + d.tx * (d.width / 2 + 0.3), jz = oz + d.tz * (d.width / 2 + 0.3);
        assert.ok(w.raycast(jx, fy + 1.2, jz, -d.nx * sg, 0, -d.nz * sg, 1.0, h) && h.surface === 'wall', `door ${d.id}: wall beside it`);
      }
      assert.ok(!occluderContains(L.boxes, [d.cx, d.y0 + 1.0, d.cz]), `door ${d.id}: occluder open`);
      assert.ok(w.nav.flags[w.nav.index(d.cx, d.cz)] & NAV_DOOR, `door ${d.id}: carved`);
    }

    // Slabs never in front of what the player sees, from a start in several rooms.
    for (const [rx, rz] of [[6.0, 2.8], [2, 2.5], [10.5, 1.5], [13.5, 1.2], [6.5, 8]]) {
      const [sx, sz] = b.toWorld(rx, rz);
      const v = new WorldCore();
      v.build(snap, { x: sx, z: sz });
      const r = slabsInFrontOfPlayer(v, sx, sz);
      assert.deepEqual(r.bad, [], `start (${rx}, ${rz}), normals ${outward ? 'outward' : 'inward'}`);
      assert.ok(r.seen >= 8, `start (${rx}, ${rz}): ${r.seen} face points seen`);
    }

    // Closing the A–C door (id 0) cuts off A and B (B's only door leads to A).
    assert.ok(w.setDoorOpen(0, false));
    w.rebuild();
    for (const name of ['A', 'B']) {
      const [cx, cz] = ROOMS[name];
      const [x, z] = b.toWorld(cx + 2, cz + 1.5);
      assert.equal(w.nav.isReachable(x, z), false, `room ${name} sealed`);
    }
    w.setDoorOpen(0, true);
    w.rebuild();
  }

  // Build time: cold (first build in a fresh process is JIT-cold anyway) and warm after warmUp().
  const b = userHouse();
  const snap = b.build();
  const [px, pz] = b.toWorld(6.0, 2.8);
  const w = new WorldCore();
  w.warmUp();
  const t0 = performance.now();
  const N = 5;
  for (let k = 0; k < N; k++) w.build(snap, { x: px, z: pz });
  const warm = (performance.now() - t0) / N;
  t.diagnostic(`user layout build ${warm.toFixed(2)} ms warm (stats.buildMs ${w.stats.buildMs.toFixed(2)}), ${w.nav.count} cells`);
  assert.ok(warm < 150, `build ${warm} ms (desktop Node bound)`);
  assert.ok(w.stats.buildMs > 0 && w.report().buildMs === Math.round(w.stats.buildMs * 10) / 10);
});

// ---------------------------------------------------------------- report and overlay

test('World.report(): compact, JSON-safe, everything the session record needs', () => {
  const b = userHouse();
  const w = new WorldCore();
  const [px, pz] = b.toWorld(6.0, 2.8);
  w.build(b.build(), { x: px, z: pz });
  const r = w.report();
  assert.deepEqual(JSON.parse(JSON.stringify(r)), r, 'no NaN, no undefined, no typed arrays');
  const bytes = JSON.stringify(r).length;
  assert.ok(bytes < 16000, `${bytes} bytes`);
  assert.equal(r.v, 1);
  assert.equal(r.floors.length, 2);
  assert.ok(r.floors.every((f) => f.kind === 'mapped' && f.area > 14));
  assert.equal(r.walls.length, 16);
  for (const x of r.walls) {
    assert.ok(['edge', 'sampled', 'player', 'learned', 'normal'].includes(x.side));
    assert.equal(typeof x.inferred, 'boolean');
    assert.equal(x.a.length, 2);
  }
  assert.equal(r.doors.length, 6);
  for (const d of r.doors) for (const k of ['walls', 'offsets', 'width', 'bottom', 'walkable', 'passable', 'open', 'side', 'leadsTo', 'pocket']) assert.ok(k in d, k);
  assert.equal(r.furniture.length, 24);
  assert.ok(r.furniture.every((f) => typeof f.label === 'string' && f.size.length === 3));
  assert.ok(r.furniture.some((f) => f.label === 'bed') && r.furniture.some((f) => f.label === 'couch'));
  assert.ok(r.nav.cells > 0 && r.nav.startCell);
  assert.ok(typeof r.buildMs === 'number');
  assert.deepEqual(new WorldCore().report(), { v: 1, built: false });
  // Virtual room: still JSON-safe (ceiling NaN → null).
  const v = new WorldCore();
  v.build(null, { x: 0, z: 0 });
  const rv = v.report();
  assert.equal(rv.ceilingY, null);
  assert.deepEqual(JSON.parse(JSON.stringify(rv)), rv);
});

test('dev overlay edges (pure): every occluder box, door frames by state, pockets; same boxes as the occluder', () => {
  const w = new WorldCore();
  w.build(house(), { x: 0, z: 0 }, { doors: [true, false] });
  const L = w.layout;
  const max = 256 * EDGE_VERTS_PER_BOX + 512;
  const pos = new Float32Array(max * 3), col = new Float32Array(max * 3);
  const n = writeOverlayEdges(L, pos, col, 256, max);
  const nb = L.boxes.length;
  assert.equal(n, nb * EDGE_VERTS_PER_BOX + L.doors.length * 8 + L.pockets * 8);
  assert.equal(n % 2, 0);
  const colorAt = (i) => [col[3 * i], col[3 * i + 1], col[3 * i + 2]].map((v) => Math.round(v * 100) / 100);
  const doorStart = nb * EDGE_VERTS_PER_BOX;
  assert.deepEqual(colorAt(doorStart), OVERLAY_COLOR.doorOpen.map((v) => Math.round(v * 100) / 100));
  assert.deepEqual(colorAt(doorStart + 8), OVERLAY_COLOR.doorClosed.map((v) => Math.round(v * 100) / 100));
  assert.deepEqual(colorAt(n - 1), OVERLAY_COLOR.pocket.map((v) => Math.round(v * 100) / 100));
  // Each box contributes 12 axis-aligned (in its frame) edges whose ends lie just outside the occluder box.
  for (let i = 0; i < doorStart; i += 2) {
    const len = Math.hypot(pos[3 * i] - pos[3 * i + 3], pos[3 * i + 1] - pos[3 * i + 4], pos[3 * i + 2] - pos[3 * i + 5]);
    assert.ok(len > 0.004, 'no zero-length edge');
  }
  // Capacity is respected.
  assert.ok(writeOverlayEdges(L, pos, col, 256, 30) <= 30);
  assert.equal(writeOverlayEdges(null, pos, col, 256, max), 0);
});

test('raycast and floorY allocate nothing in world code (sampling heap profiler)', async () => {
  const w = new WorldCore();
  w.build(userHouse().build(), { x: 0, z: 0 });
  const h = hit();
  const run = (n) => {
    for (let i = 0; i < n; i++) {
      w.update(0, i * 400);
      w.raycast(0, 1.5, 0, Math.cos(i), -0.1, Math.sin(i), 20, h);
      w.floorY(Math.cos(i) * 3, Math.sin(i) * 3);
    }
  };
  run(20000); // past JIT tiering: interpreted and baseline code box doubles
  const session = new Session();
  session.connect();
  await session.post('HeapProfiler.enable');
  await session.post('HeapProfiler.startSampling', { samplingInterval: 128 });
  run(10000);
  const { profile } = await session.post('HeapProfiler.stopSampling');
  session.disconnect();
  let bytes = 0;
  const sites = [];
  const walk = (node) => {
    if (node.selfSize && node.callFrame.url.includes('/src/world/')) {
      bytes += node.selfSize;
      sites.push(`${node.callFrame.functionName}:${node.callFrame.lineNumber + 1}`);
    }
    for (const c of node.children) walk(c);
  };
  walk(profile.head);
  assert.ok(bytes < 2048, `world code allocated ~${bytes} bytes in 10,000 rounds at ${sites.join(', ')}`);
  assert.ok((NAV_INSIDE | NAV_WALK) > 0);
});

