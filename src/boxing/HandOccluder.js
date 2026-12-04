// @ts-check
import * as THREE from 'three';
import { JOINTS } from '../xr/Input.js';

/**
 * Your real hands in front of him. In passthrough the boxer is drawn over everything the cameras see, your hands
 * included; this draws an invisible stand-in of each hand and forearm into the depth buffer first (no colour), so
 * wherever your hand is nearer than his body he is cut away and the passthrough shows your real hand. Where he is
 * nearer (your fist sunk into his face) he still covers it, as a real head would.
 *
 * - Tracked hands: a sphere per joint (its tracked radius + 4 mm) and a tapered rod along every bone, the knuckle
 *   webbing and the palm, plus the forearm (wrist back 26 cm along the hand's line).
 * - Controllers: the fist round the controller (a 7 cm sphere at the grip) and the forearm behind it.
 *
 * Two instanced meshes, one depth-only material (the same as the room's occluders); allocation-free per frame.
 */

/** Bones as joint index pairs: the fingers, the metacarpals from the wrist, the webbing between the knuckles, across the palm. */
const BONES = (() => {
  const b = [[0, 1], [1, 2], [2, 3], [3, 4]];
  for (let f = 0; f < 4; f++) { const o = 5 + f * 5; b.push([0, o]); for (let k = 0; k < 4; k++) b.push([o + k, o + k + 1]); }
  b.push([2, 6], [6, 11], [11, 16], [16, 21], [5, 10], [10, 15], [15, 20], [1, 5], [0, 10], [0, 15]);
  return b;
})();
const PAD = 0.004, FOREARM = 0.26, ARM_R = 0.038, FIST_R = 0.07;
const PER_HAND_S = JOINTS.length + 1, PER_HAND_C = BONES.length + 1;

export class HandOccluder {
  /** @param {THREE.Scene} scene */
  constructor(scene) {
    this.mat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: true, depthTest: true });
    const cyl = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true); // unit rod along Y, centred
    this.spheres = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 12, 8), this.mat, PER_HAND_S * 2);
    this.rods = new THREE.InstancedMesh(cyl, this.mat, PER_HAND_C * 2);
    for (const m of [this.spheres, this.rods]) {
      m.name = 'handOccluder'; m.renderOrder = -10; m.frustumCulled = false; m.count = 0; m.visible = false;
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage); scene.add(m);
    }
    this.meshes = [this.spheres, this.rods];
    this.warm = false;
    this._m = new THREE.Matrix4(); this._q = new THREE.Quaternion(); this._p = new THREE.Vector3(); this._s = new THREE.Vector3(); this._d = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
  }

  /** @param {boolean} on */
  setWarm(on) {
    this.warm = on;
    for (const m of this.meshes) { m.visible = on; m.count = on ? 1 : 0; }
    if (on) { this.spheres.setMatrixAt(0, this._m.makeScale(0.01, 0.01, 0.01)); this.rods.setMatrixAt(0, this._m); }
  }

  /** @private */
  sphere(x, y, z, r) {
    const i = this.spheres.count++;
    this.spheres.setMatrixAt(i, this._m.makeScale(r, r, r).setPosition(x, y, z));
  }

  /** @private a rod from a to b, radius r */
  rod(ax, ay, az, bx, by, bz, r) {
    const d = this._d.set(bx - ax, by - ay, bz - az), l = d.length();
    if (l < 1e-4) return;
    d.multiplyScalar(1 / l);
    this._q.setFromUnitVectors(this._up, d);
    const i = this.rods.count++;
    this.rods.setMatrixAt(i, this._m.compose(this._p.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), this._q, this._s.set(r, l, r)));
  }

  /**
   * @param {any} input Input (left/right: hasJoints, joints, radii, hasFist, fist)
   * @param {boolean} show
   */
  update(input, show) {
    if (this.warm) return;
    this.spheres.count = 0; this.rods.count = 0;
    if (show && input) for (let h = 0; h < 2; h++) {
      const s = h ? input.right : input.left;
      if (s.hasJoints) {
        const J = s.joints, R = s.radii;
        for (let k = 0; k < JOINTS.length; k++) this.sphere(J[k * 16 + 12], J[k * 16 + 13], J[k * 16 + 14], (R[k] || 0.01) + PAD);
        for (let k = 0; k < BONES.length; k++) {
          const a = BONES[k][0] * 16 + 12, b = BONES[k][1] * 16 + 12;
          this.rod(J[a], J[a + 1], J[a + 2], J[b], J[b + 1], J[b + 2], Math.min(R[BONES[k][0]] || 0.01, R[BONES[k][1]] || 0.01) + PAD);
        }
        // the forearm: back from the wrist along the middle metacarpal's line
        const w = 12, m = 10 * 16 + 12;
        let dx = J[w] - J[m], dy = J[w + 1] - J[m + 1], dz = J[w + 2] - J[m + 2];
        const l = Math.hypot(dx, dy, dz) || 1; dx /= l; dy /= l; dz /= l;
        this.sphere(J[w], J[w + 1], J[w + 2], ARM_R);
        this.rod(J[w], J[w + 1], J[w + 2], J[w] + dx * FOREARM, J[w + 1] + dy * FOREARM, J[w + 2] + dz * FOREARM, ARM_R);
      } else if (s.hasFist) {
        // a controller in the fist: the fist round it, the forearm behind (the fist frame's +Z, away from the knuckles)
        const f = s.fist, x = f[12], y = f[13], z = f[14], bx = f[8], by = f[9], bz = f[10];
        this.sphere(x, y, z, FIST_R);
        this.rod(x + bx * 0.05, y + by * 0.05, z + bz * 0.05, x + bx * (0.05 + FOREARM), y + by * (0.05 + FOREARM), z + bz * (0.05 + FOREARM), ARM_R);
      }
    }
    for (const m of this.meshes) { m.visible = m.count > 0; if (m.visible) m.instanceMatrix.needsUpdate = true; }
  }

  hide() { for (const m of this.meshes) { m.count = 0; m.visible = false; } }
}
