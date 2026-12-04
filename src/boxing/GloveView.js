// @ts-check
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { GLOVE_R } from './Strike.js';

/**
 * Your boxing gloves (16 oz, red leather, white cuff band), drawn on your fists: a controller's grip or a tracked
 * hand (Input's `fist` frame: -Z the punching face, +Y the back of the hand). In passthrough the boxer is drawn over
 * your real hands; the gloves are real geometry in the room, so they show in front of him and sink into him on contact
 * the way the hit test sees them (the punching face sits on the GLOVE_R sphere).
 *
 * Built once from primitives (no asset); one material, two meshes (the left is the mirror). Allocation-free per frame.
 */

const LEATHER = [0.48, 0.035, 0.03], BAND = [0.9, 0.88, 0.84];

/** @param {THREE.BufferGeometry} g @param {number[]} c */
function paint(g, c) {
  const n = g.attributes.position.count, a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { a[i * 3] = c[0]; a[i * 3 + 1] = c[1]; a[i * 3 + 2] = c[2]; }
  g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  return g;
}

/** Glove profile along its axis: [distance forward of the fist's centre (m), radius (m)], punching face to cuff. */
const PROFILE = [[GLOVE_R, 0], [GLOVE_R - 0.004, 0.024], [GLOVE_R - 0.012, 0.042], [0.035, 0.055], [0.015, 0.06], [-0.01, 0.06], [-0.035, 0.056],
  [-0.055, 0.051], [-0.0685, 0.0485], [-0.0695, 0.0492], [-0.0845, 0.0482], [-0.0855, 0.047], [-0.11, 0.0455], [-0.15, 0.0435], [-0.165, 0.043], [-0.166, 0.02], [-0.1665, 0]];
/** The white band's span along the axis. */
const BAND_A = [-0.0855, -0.0685];

/** The right glove in the fist frame (m): one lathed shell (padded fist tapering into the cuff, white band) and the thumb. */
export function gloveGeometry() {
  const pts = PROFILE.map(([a, r]) => new THREE.Vector2(r, a));
  let body = new THREE.LatheGeometry(pts, 40);
  body.applyMatrix4(new THREE.Matrix4().makeRotationX(-Math.PI / 2)); // lathe Y → -Z (the punching face forward)
  body.deleteAttribute('uv'); body.deleteAttribute('normal');
  body = mergeVertices(body);
  // the cross-section: a little taller over the knuckles than wide, flatter on the palm side; the knuckle roll rides high
  const P = body.attributes.position, col = new Float32Array(P.count * 3);
  for (let i = 0; i < P.count; i++) {
    const x = P.getX(i), y = P.getY(i), z = P.getZ(i), a = -z, fist = Math.max(0, Math.min(1, (a + 0.05) / 0.06));
    const ny = y > 0 ? y * (1 + 0.08 * fist) + 0.006 * fist : y * (1 - 0.1 * fist);
    P.setXYZ(i, x * (1 - 0.03 * fist), ny, z);
    const c = a > BAND_A[0] && a < BAND_A[1] ? BAND : LEATHER;
    col[i * 3] = c[0]; col[i * 3 + 1] = c[1]; col[i * 3 + 2] = c[2];
  }
  body.setAttribute('color', new THREE.BufferAttribute(col, 3));
  body.computeVertexNormals();
  // the thumb: along the inner side, its tip sewn into the fist just behind the knuckles
  const th = new THREE.CapsuleGeometry(0.019, 0.05, 6, 16);
  th.deleteAttribute('uv');
  th.applyMatrix4(new THREE.Matrix4().makeRotationX(Math.PI / 2).premultiply(new THREE.Matrix4().makeRotationY(-0.22)).premultiply(new THREE.Matrix4().makeRotationZ(0.35))
    .setPosition(-0.043, 0.008, -0.016));
  paint(th, LEATHER);
  const m = mergeGeometries([body.toNonIndexed(), th.toNonIndexed()], false);
  if (!m) throw new Error('GloveView: merge failed');
  return m;
}

/** The mirror image (left glove): x negated, winding reversed. */
function mirror(g) {
  const m = g.clone(), p = m.attributes.position, n = m.attributes.normal;
  for (let i = 0; i < p.count; i++) { p.setX(i, -p.getX(i)); n.setX(i, -n.getX(i)); }
  // non-indexed triangles: swap the 2nd and 3rd vertex of each
  for (const k of Object.keys(m.attributes)) {
    const a = m.attributes[k], s = a.itemSize, arr = a.array;
    for (let t = 0; t < a.count; t += 3) for (let c = 0; c < s; c++) { const i1 = (t + 1) * s + c, i2 = (t + 2) * s + c, v = arr[i1]; arr[i1] = arr[i2]; arr[i2] = v; }
  }
  return m;
}

export class GloveView {
  /** @param {THREE.Scene} scene */
  constructor(scene) {
    const right = gloveGeometry();
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0, envMapIntensity: 0.8 });
    this.meshes = [new THREE.Mesh(mirror(right), this.mat), new THREE.Mesh(right, this.mat)];
    for (const m of this.meshes) { m.name = 'glove'; m.matrixAutoUpdate = false; m.visible = false; m.frustumCulled = false; scene.add(m); }
    this.warm = false;
  }

  /** @param {boolean} on */
  setWarm(on) { this.warm = on; for (const m of this.meshes) m.visible = on; }

  /**
   * @param {{ left: { hasFist: boolean, fist: Float32Array }, right: { hasFist: boolean, fist: Float32Array } }|null} input
   * @param {boolean} show
   */
  update(input, show) {
    if (this.warm) return;
    for (let h = 0; h < 2; h++) {
      const s = input ? (h ? input.right : input.left) : null, m = this.meshes[h];
      m.visible = !!(show && s && s.hasFist);
      if (!m.visible) continue;
      m.matrix.fromArray(/** @type {any} */ (s).fist);
      m.matrixWorld.copy(m.matrix);
    }
  }

  hide() { for (const m of this.meshes) m.visible = false; }
}
