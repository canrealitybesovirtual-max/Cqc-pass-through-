// v0.6: the user's real house from the v0.5 headset session (tests/fixtures/house-v05-device.json: the Space Setup
// snapshot v2 with its global mesh, plus the learned overlay rebuilt from the session's world report: 9 learned
// walls, the 2 walked openings, 4 learned boxes; the 4 small learned floors and the walked points are not in the v0.5
// record) replayed in Node through the same build the headset ran.
// b0.1: the shooter's path, cover, defender and breach checks on this house were removed with the enemies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hydrateSnapshot, normalizeSnapshot } from '../../src/world/Snapshot.js';
import { WorldCore } from '../../src/world/WorldCore.js';

const FX = JSON.parse(readFileSync(new URL('../fixtures/house-v05-device.json', import.meta.url), 'utf8'));
const START = FX._session.start;
const snap = await hydrateSnapshot(normalizeSnapshot(FX));
const W = new WorldCore({ roam: true });
W.build(snap, START, { roam: true, mesh: true });
W.finishBake();

test('the recorded house (with the learned overlay) builds as on the headset', () => {
  const E = FX._session.expect;
  assert.equal(W.layout.walls.length, E.walls);
  assert.equal(W.layout.doors.length, E.doors);
  assert.equal(W.stats.rooms, E.rooms);
  assert.equal(W.stats.hiddenRooms, E.hiddenRooms);
  // the 4 small learned floors are missing from the record: within 2 %
  assert.ok(Math.abs(W.stats.walkable - E.walkable) / E.walkable < 0.02, `walkable ${W.stats.walkable}`);
  assert.ok(W.roamIndex.fieldsReady);
});
