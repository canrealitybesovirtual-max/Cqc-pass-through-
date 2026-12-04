// @ts-check
/**
 * The boxer's hitboxes and the gloves' swept test against them. Pure: no three.js, no DOM; allocation-free after
 * construction.
 *
 * Capsules come from the bake (fitted to this body's surface, `GoreData` header.capsules): a segment a→b and a radius
 * in its joint's local frame (cm). `update` puts them in the world from the joints' world matrices (which carry the
 * root's cm→m scale; the radius is scaled by the matrix's own scale). `sweep` moves a glove sphere from p0 to p1 and
 * returns the FIRST capsule it touches: contact needs the glove's surface to meet the capsule's somewhere along the
 * path, so a fast punch cannot pass between frames and a punch that stops short touches nothing. The sweep is in each
 * capsule's moving frame (the body's own motion since the last update is subtracted), so a boxer leaning into a still
 * glove is struck, and a slip away from a punch takes speed off it.
 *
 * Head, neck and torso are not capsule-shaped (the brow, the nose, the chin, the chest under a hoodie), so for them the
 * capsule is only the broad phase: the contact is the first touch of the glove sphere on the baked surface points of
 * that joint (skin and clothing, ~1-2 cm apart), solved exactly per point along the path. A glove that passes through
 * the capsule's corner in front of the brow, but not the brow, touches nothing.
 */

/** @typedef {{ t: number, x: number, y: number, z: number, nx: number, ny: number, nz: number, capsule: number, vx: number, vy: number, vz: number }} SweepHit */

/** Region of a capsule name (twin capsules share one). */
export function regionOf(name) {
  return name.replace(/_[ab]$/, '');
}

/** W[o..o+2] = M · L[o..o+2] (column-major 4×4, a point). */
function xform(M, L, W, o) {
  const x = L[o], y = L[o + 1], z = L[o + 2];
  W[o] = M[0] * x + M[4] * y + M[8] * z + M[12];
  W[o + 1] = M[1] * x + M[5] * y + M[9] * z + M[13];
  W[o + 2] = M[2] * x + M[6] * y + M[10] * z + M[14];
}

/** Regions whose contact is solved on the surface points (not capsule-shaped). */
const REFINE = /^(head|neck|chest|abdomen|belly|pelvis)$/;

export class Hitboxes {
  /**
   * @param {{ name: string, joint: number, a: number[], b: number[], r: number }[]} capsules
   * @param {{ samples: Float32Array, ranges: number[][] }} [surface] the bake's surface samples (joint-local, grouped by joint)
   */
  constructor(capsules, surface) {
    if (capsules.length > 31) throw new Error('Hitboxes: at most 31 capsules (bit masks)');
    this.n = capsules.length;
    this.names = capsules.map((c) => c.name);
    this.regions = capsules.map((c) => regionOf(c.name));
    this.joint = Int16Array.from(capsules.map((c) => c.joint));
    this.la = Float32Array.from(capsules.flatMap((c) => c.a));
    this.lb = Float32Array.from(capsules.flatMap((c) => c.b));
    this.lr = Float32Array.from(capsules.map((c) => c.r));
    /** World ends and radius (m), and the ends at the previous update. */
    this.a = new Float32Array(this.n * 3);
    this.b = new Float32Array(this.n * 3);
    this.r = new Float32Array(this.n);
    this.pa = new Float32Array(this.n * 3);
    this.pb = new Float32Array(this.n * 3);
    this.has = false;
    /** @type {ArrayLike<ArrayLike<number>>|null} */ this.jw = null;
    /** Seconds between the last two updates (for the surface's velocity). */
    this.dt = 1 / 72;
    /** World bounding sphere of all capsules, and the largest end displacement in the last update. */
    this.cx = 0; this.cy = 0; this.cz = 0; this.cr = 0; this.maxMove = 0;
    /** @type {SweepHit} */ this._h = { t: 0, x: 0, y: 0, z: 0, nx: 0, ny: 0, nz: 0, capsule: -1, vx: 0, vy: 0, vz: 0 };
    this._q = new Float64Array(4); // closest axis point, and its axis parameter
    this.minGapCapsule = -1;
    /** Exact surface test per capsule: [start, end) of its joint's samples, or empty. */
    this.surf = surface ? surface.samples : null;
    this.s0 = new Int32Array(this.n); this.s1 = new Int32Array(this.n);
    if (surface) {
      for (let i = 0; i < this.n; i++) {
        if (!REFINE.test(this.regions[i])) continue;
        const r = surface.ranges[this.joint[i]];
        if (r && r[1] > r[0]) { this.s0[i] = r[0]; this.s1[i] = r[1]; }
      }
    }
    this._sh = new Float64Array(7); // the surface hit: t, local point, local normal
    this._surfHit = new Float64Array(7);
    this._surfI = -1;
  }

  /**
   * First touch of a glove sphere moving S→E (world) on capsule i's surface points, or 2 for none, -1 when it starts
   * touching them. The point and normal (local) are left in `_sh`.
   * @private
   */
  surfaceFirst(i, M, sx, sy, sz, ex, ey, ez, rg) {
    const P = /** @type {Float32Array} */ (this.surf);
    // world → joint-local: M = [R·s | t], so local = Rᵀ(p - t) / s = M3ᵀ(p - t) / s²
    const s2 = M[0] * M[0] + M[1] * M[1] + M[2] * M[2], k = 1 / s2;
    const qx = sx - M[12], qy = sy - M[13], qz = sz - M[14];
    const Sx = (M[0] * qx + M[1] * qy + M[2] * qz) * k, Sy = (M[4] * qx + M[5] * qy + M[6] * qz) * k, Sz = (M[8] * qx + M[9] * qy + M[10] * qz) * k;
    const Ex = (M[0] * ex + M[1] * ey + M[2] * ez) * k, Ey = (M[4] * ex + M[5] * ey + M[6] * ez) * k, Ez = (M[8] * ex + M[9] * ey + M[10] * ez) * k;
    const R = rg / Math.sqrt(s2), R2 = R * R, a = Ex * Ex + Ey * Ey + Ez * Ez;
    let best = 2, bj = -1;
    for (let j = this.s0[i], o = j * 8; j < this.s1[i]; j++, o += 8) {
      const dx = Sx - P[o], dy = Sy - P[o + 1], dz = Sz - P[o + 2];
      const c = dx * dx + dy * dy + dz * dz - R2;
      if (c <= 0) return -1;
      if (a < 1e-12) continue;
      const b = 2 * (Ex * dx + Ey * dy + Ez * dz);
      if (b >= 0) continue; // moving away from this point
      const disc = b * b - 4 * a * c;
      if (disc < 0) continue;
      const t = (-b - Math.sqrt(disc)) / (2 * a);
      if (t < best) { best = t; bj = o; }
    }
    if (bj >= 0 && best <= 1) {
      const h = this._sh;
      h[0] = best; h[1] = P[bj]; h[2] = P[bj + 1]; h[3] = P[bj + 2]; h[4] = P[bj + 3]; h[5] = P[bj + 4]; h[6] = P[bj + 5];
    }
    return best;
  }

  /**
   * @param {ArrayLike<ArrayLike<number>>} jointWorld per joint, column-major 4×4 world matrices
   * @param {number} dt seconds since the previous update
   */
  update(jointWorld, dt) {
    this.jw = jointWorld;
    if (this.has) { this.pa.set(this.a); this.pb.set(this.b); }
    let sx = 0, sy = 0, sz = 0;
    for (let i = 0; i < this.n; i++) {
      const M = jointWorld[this.joint[i]], o = i * 3;
      xform(M, this.la, this.a, o);
      xform(M, this.lb, this.b, o);
      this.r[i] = this.lr[i] * Math.hypot(M[0], M[1], M[2]);
      sx += this.a[o] + this.b[o]; sy += this.a[o + 1] + this.b[o + 1]; sz += this.a[o + 2] + this.b[o + 2];
    }
    if (!this.has) { this.pa.set(this.a); this.pb.set(this.b); this.has = true; }
    this.dt = dt > 1e-4 ? dt : 1 / 72;
    const k = 1 / (2 * this.n);
    this.cx = sx * k; this.cy = sy * k; this.cz = sz * k;
    let cr = 0, mv = 0;
    for (let i = 0; i < this.n; i++) {
      const o = i * 3, A = this.a, B = this.b;
      cr = Math.max(cr, Math.hypot(A[o] - this.cx, A[o + 1] - this.cy, A[o + 2] - this.cz) + this.r[i],
        Math.hypot(B[o] - this.cx, B[o + 1] - this.cy, B[o + 2] - this.cz) + this.r[i]);
      mv = Math.max(mv, Math.hypot(A[o] - this.pa[o], A[o + 1] - this.pa[o + 1], A[o + 2] - this.pa[o + 2]),
        Math.hypot(B[o] - this.pb[o], B[o + 1] - this.pb[o + 1], B[o + 2] - this.pb[o + 2]));
    }
    this.cr = cr; this.maxMove = mv;
  }

  /**
   * Distance from p to capsule i's axis; the closest axis point and its parameter are left in `_q`.
   * @param {number} i @param {number} px @param {number} py @param {number} pz
   */
  axisDist(i, px, py, pz) {
    const o = i * 3, A = this.a, B = this.b;
    const ax = A[o], ay = A[o + 1], az = A[o + 2];
    const dx = B[o] - ax, dy = B[o + 1] - ay, dz = B[o + 2] - az;
    const L2 = dx * dx + dy * dy + dz * dz;
    let t = L2 > 1e-12 ? ((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / L2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const q = this._q;
    q[0] = ax + dx * t; q[1] = ay + dy * t; q[2] = az + dz * t; q[3] = t;
    return Math.hypot(px - q[0], py - q[1], pz - q[2]);
  }

  /** Smallest gap between the glove sphere and capsule i along a straight path (ternary search; convex). @private */
  minGapOnPath(i, sx, sy, sz, ex, ey, ez, rg) {
    let lo = 0, hi = 1;
    for (let k = 0; k < 22; k++) {
      const t1 = lo + (hi - lo) / 3, t2 = hi - (hi - lo) / 3;
      if (this.gap(i, sx + ex * t1, sy + ey * t1, sz + ez * t1, rg) < this.gap(i, sx + ex * t2, sy + ey * t2, sz + ez * t2, rg)) hi = t2; else lo = t1;
    }
    const t = (lo + hi) / 2;
    return this.gap(i, sx + ex * t, sy + ey * t, sz + ez * t, rg);
  }

  /** Signed gap between a glove sphere (radius rg) at p and capsule i; negative = overlapping. */
  gap(i, px, py, pz, rg) {
    return this.axisDist(i, px, py, pz) - this.r[i] - rg;
  }

  /** Bit mask of the capsules within `margin` of a glove sphere at p (contact that must clear before a new hit). */
  touching(px, py, pz, rg, margin) {
    let m = 0;
    // surface-solved capsules are not skipped: their sweep rejects a start already on the skin by itself
    for (let i = 0; i < this.n; i++) if (this.s1[i] <= this.s0[i] && this.gap(i, px, py, pz, rg) < margin) m |= 1 << i;
    return m;
  }

  /**
   * The glove's clearance from what it touches on capsule i: the baked surface where it is solved there, else the
   * capsule (m; negative = inside).
   */
  contactGap(i, px, py, pz, rg) {
    if (this.s1[i] <= this.s0[i] || !this.jw) return this.gap(i, px, py, pz, rg);
    const P = /** @type {Float32Array} */ (this.surf), M = this.jw[this.joint[i]];
    const s2 = M[0] * M[0] + M[1] * M[1] + M[2] * M[2], k = 1 / s2;
    const qx = px - M[12], qy = py - M[13], qz = pz - M[14];
    const lx = (M[0] * qx + M[1] * qy + M[2] * qz) * k, ly = (M[4] * qx + M[5] * qy + M[6] * qz) * k, lz = (M[8] * qx + M[9] * qy + M[10] * qz) * k;
    let best = Infinity;
    for (let j = this.s0[i], o = j * 8; j < this.s1[i]; j++, o += 8) {
      const dx = lx - P[o], dy = ly - P[o + 1], dz = lz - P[o + 2], d = dx * dx + dy * dy + dz * dz;
      if (d < best) best = d;
    }
    return Math.sqrt(best * s2) - rg;
  }

  /**
   * Sweep a glove sphere (radius rg) from p0 to p1 against every capsule not in `skip`; the first one touched, or null.
   * The hit's velocity is the glove's relative to that point of the body (m/s), its normal points out of the body.
   * @param {number} x0 @param {number} y0 @param {number} z0 @param {number} x1 @param {number} y1 @param {number} z1
   * @param {number} rg @param {number} [skip] capsule bit mask to ignore
   * @returns {SweepHit|null} (a reused object)
   */
  sweep(x0, y0, z0, x1, y1, z1, rg, skip = 0) {
    // quick reject: the path never comes near the body (allowing for its own motion)
    const mx = x1 - x0, my = y1 - y0, mz = z1 - z0, m2 = mx * mx + my * my + mz * mz;
    let tc = m2 > 1e-12 ? ((this.cx - x0) * mx + (this.cy - y0) * my + (this.cz - z0) * mz) / m2 : 0;
    tc = tc < 0 ? 0 : tc > 1 ? 1 : tc;
    if (Math.hypot(x0 + mx * tc - this.cx, y0 + my * tc - this.cy, z0 + mz * tc - this.cz) > this.cr + rg + this.maxMove) return null;
    let bestT = 2, bi = -1, bsx = 0, bsy = 0, bsz = 0;
    this._surfI = -1;
    const q = this._q;
    for (let i = 0; i < this.n; i++) {
      if (skip & (1 << i)) continue;
      // the glove's start in this capsule's current frame: p0 plus the motion of the capsule point nearest it
      this.axisDist(i, x1, y1, z1);
      const s = q[3], o = i * 3;
      const ddx = (this.a[o] - this.pa[o]) * (1 - s) + (this.b[o] - this.pb[o]) * s;
      const ddy = (this.a[o + 1] - this.pa[o + 1]) * (1 - s) + (this.b[o + 1] - this.pb[o + 1]) * s;
      const ddz = (this.a[o + 2] - this.pa[o + 2]) * (1 - s) + (this.b[o + 2] - this.pb[o + 2]) * s;
      const sx = x0 + ddx, sy = y0 + ddy, sz = z0 + ddz, ex = x1 - sx, ey = y1 - sy, ez = z1 - sz;
      if (this.s1[i] > this.s0[i]) {
        // broad phase: the path must come within 2 cm of the capsule; then the exact first touch on the surface
        if (this.minGapOnPath(i, sx, sy, sz, ex, ey, ez, rg) > 0.02) continue;
        const t = this.surfaceFirst(i, /** @type {any} */ (this.jw)[this.joint[i]], sx, sy, sz, ex, ey, ez, rg);
        if (t < 0 || t > 1 || t >= bestT) continue;
        bestT = t; bi = i; bsx = sx; bsy = sy; bsz = sz; this._surfHit.set(this._sh); this._surfI = i;
        continue;
      }
      if (this.gap(i, sx, sy, sz, rg) <= 0) continue; // already in contact: not a new hit
      // the gap along a straight path is convex: ternary-search its minimum, then bisect for the first touch
      let lo = 0, hi = 1;
      for (let k = 0; k < 22; k++) {
        const t1 = lo + (hi - lo) / 3, t2 = hi - (hi - lo) / 3;
        if (this.gap(i, sx + ex * t1, sy + ey * t1, sz + ez * t1, rg) < this.gap(i, sx + ex * t2, sy + ey * t2, sz + ez * t2, rg)) hi = t2; else lo = t1;
      }
      const tm = (lo + hi) / 2;
      if (tm >= bestT || this.gap(i, sx + ex * tm, sy + ey * tm, sz + ez * tm, rg) > 0) continue;
      let a = 0, b = tm;
      for (let k = 0; k < 20; k++) { const t = (a + b) / 2; if (this.gap(i, sx + ex * t, sy + ey * t, sz + ez * t, rg) > 0) a = t; else b = t; }
      if (b < bestT) { bestT = b; bi = i; bsx = sx; bsy = sy; bsz = sz; }
    }
    if (bi < 0) return null;
    const h = this._h, ex = x1 - bsx, ey = y1 - bsy, ez = z1 - bsz;
    const px = bsx + ex * bestT, py = bsy + ey * bestT, pz = bsz + ez * bestT;
    if (this._surfI === bi && this.s1[bi] > this.s0[bi]) {
      // the touched surface point and its normal, to world
      const M = /** @type {any} */ (this.jw)[this.joint[bi]], S = this._surfHit;
      h.x = M[0] * S[1] + M[4] * S[2] + M[8] * S[3] + M[12];
      h.y = M[1] * S[1] + M[5] * S[2] + M[9] * S[3] + M[13];
      h.z = M[2] * S[1] + M[6] * S[2] + M[10] * S[3] + M[14];
      let nx = M[0] * S[4] + M[4] * S[5] + M[8] * S[6], ny = M[1] * S[4] + M[5] * S[5] + M[9] * S[6], nz = M[2] * S[4] + M[6] * S[5] + M[10] * S[6];
      const nl = Math.hypot(nx, ny, nz) || 1;
      h.nx = nx / nl; h.ny = ny / nl; h.nz = nz / nl;
    } else {
      const d = this.axisDist(bi, px, py, pz), inv = d > 1e-9 ? 1 / d : 0;
      h.nx = (px - q[0]) * inv; h.ny = (py - q[1]) * inv; h.nz = (pz - q[2]) * inv;
      h.x = q[0] + h.nx * this.r[bi]; h.y = q[1] + h.ny * this.r[bi]; h.z = q[2] + h.nz * this.r[bi];
    }
    const idt = 1 / this.dt;
    h.vx = ex * idt; h.vy = ey * idt; h.vz = ez * idt;
    h.t = bestT; h.capsule = bi;
    return h;
  }
}
