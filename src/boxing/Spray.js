// @ts-check
/**
 * Blood droplets flung by a blow: ballistic flight with gravity and quadratic air drag (sized per drop), landing on
 * the floor or a wall as a splat. Pure; a fixed pool, no allocation after construction.
 *
 * Drag on a sphere of radius r: a = -k |v| v, k = 3 ρ_air C_d / (8 ρ_blood r) (ρ_air 1.2, ρ_blood 1060 kg/m³), with
 * C_d from the Reynolds number (Schiller-Naumann: fine drops are far draggier than the 0.47 of a large sphere), so a
 * 0.3 mm mist slows within centimetres and drifts down at ~1 m/s while a 2 mm drop flies like a stone. A splat's size grows with the
 * drop and its impact speed (spreading ∝ r·We^¼), and stretches along the drop's travel when it lands obliquely.
 */

const G = 9.81;
const KDRAG = (3 * 1.2) / (8 * 1060); // ×C_d/r
const RE = (1.2 * 2) / 1.8e-5; // Reynolds number per (m/s · m of radius)

/** Drag coefficient of a sphere at Reynolds number re (Schiller-Naumann, flat above 1000). */
export function dragCoef(re) {
  return re < 1e-3 ? 24000 : re > 1000 ? 0.44 : (24 / re) * (1 + 0.15 * Math.pow(re, 0.687));
}

/**
 * @typedef {{ x: number, y: number, z: number, nx: number, ny: number, nz: number, size: number, sx: number, sy: number, sz: number, stretch: number, seed: number }} Splat
 * @typedef {(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max: number, out: Float64Array) => boolean} RayFn
 *   out = [t, nx, ny, nz] on a hit
 */

export class Spray {
  /**
   * @param {number} [max] drop pool size
   * @param {() => number} [rand]
   */
  constructor(max = 96, rand = Math.random) {
    this.max = max;
    this.rand = rand;
    this.n = 0;
    this.p = new Float32Array(max * 3); // position
    this.v = new Float32Array(max * 3); // velocity
    this.r = new Float32Array(max); // radius (m)
    this.age = new Float32Array(max);
    /** Splats this step (reused records). */
    this.splats = Array.from({ length: 32 }, () => /** @type {Splat} */ ({ x: 0, y: 0, z: 0, nx: 0, ny: 1, nz: 0, size: 0, sx: 1, sy: 0, sz: 0, stretch: 1, seed: 0 }));
    this.nSplats = 0;
    this._hit = new Float64Array(4);
  }

  /**
   * Fling `count` drops from a point. The cloud leaves along the blow (glove velocity carried over, partly) and out
   * of the surface, fanned by `spread`.
   * @param {number} x @param {number} y @param {number} z contact point
   * @param {number} nx @param {number} ny @param {number} nz surface normal (out of the body)
   * @param {number} vx @param {number} vy @param {number} vz glove velocity (m/s)
   * @param {number} count @param {number} power 0..1
   */
  emit(x, y, z, nx, ny, nz, vx, vy, vz, count, power) {
    const R = this.rand;
    for (let k = 0; k < count; k++) {
      if (this.n >= this.max) this.kill(0); // oldest first
      const i = this.n++, o = i * 3;
      // drop size: mostly fine (0.2-0.8 mm), a few heavy ones (to 2.5 mm): r = 0.2 mm · e^(2.5 u²)
      const u = R();
      this.r[i] = 0.0002 * Math.exp(2.5 * u * u);
      // the blow carries the blood on along the punch (tangential) and flicks it off the surface
      const vn = vx * nx + vy * ny + vz * nz;
      const tx = vx - vn * nx, ty = vy - vn * ny, tz = vz - vn * nz;
      const carry = 0.35 + 0.45 * R(), off = (0.6 + 2.2 * R()) * (0.4 + power);
      const jx = R() - 0.5, jy = R() - 0.5, jz = R() - 0.5, jit = 1.4 * (0.3 + power);
      this.v[o] = tx * carry + nx * off + jx * jit;
      this.v[o + 1] = ty * carry + ny * off + jy * jit + 0.4 * R();
      this.v[o + 2] = tz * carry + nz * off + jz * jit;
      this.p[o] = x + nx * 0.004; this.p[o + 1] = y + ny * 0.004; this.p[o + 2] = z + nz * 0.004;
      this.age[i] = 0;
    }
  }

  /** Remove drop i (swap with the last). @param {number} i */
  kill(i) {
    const j = --this.n;
    if (i !== j) {
      this.p.copyWithin(i * 3, j * 3, j * 3 + 3); this.v.copyWithin(i * 3, j * 3, j * 3 + 3);
      this.r[i] = this.r[j]; this.age[i] = this.age[j];
    }
  }

  /**
   * Advance the drops; landings go to `splats[0..nSplats)`.
   * @param {number} dt
   * @param {number} floorY
   * @param {RayFn|null} [ray] world raycast for walls and furniture
   */
  step(dt, floorY, ray = null) {
    this.nSplats = 0;
    const H = this._hit;
    for (let i = this.n - 1; i >= 0; i--) {
      const o = i * 3, ri = this.r[i];
      let vx = this.v[o], vy = this.v[o + 1], vz = this.v[o + 2];
      // semi-implicit drag: v / (1 + k|v|dt) is stable for the finest mist at any frame time
      const sp = Math.hypot(vx, vy, vz), k = (KDRAG * dragCoef(RE * sp * ri)) / ri, f = 1 / (1 + k * sp * dt);
      vx *= f; vy = vy * f - G * dt; vz *= f;
      const dx = vx * dt, dy = vy * dt, dz = vz * dt;
      const px = this.p[o], py = this.p[o + 1], pz = this.p[o + 2];
      this.v[o] = vx; this.v[o + 1] = vy; this.v[o + 2] = vz;
      this.age[i] += dt;
      let landed = false, lx = 0, ly = 0, lz = 0, nx = 0, ny = 1, nz = 0;
      const len = Math.hypot(dx, dy, dz);
      if (ray && len > 1e-6 && ray(px, py, pz, dx / len, dy / len, dz / len, len, H)) {
        landed = true; lx = px + dx / len * H[0]; ly = py + dy / len * H[0]; lz = pz + dz / len * H[0];
        nx = H[1]; ny = H[2]; nz = H[3];
      } else if (py + dy <= floorY) {
        const t = dy < 0 ? (py - floorY) / -dy : 0;
        landed = true; lx = px + dx * t; ly = floorY; lz = pz + dz * t;
      }
      if (landed) {
        this.splat(lx, ly, lz, nx, ny, nz, vx, vy, vz, this.r[i]);
        this.kill(i);
      } else if (this.age[i] > 3) this.kill(i);
      else { this.p[o] = px + dx; this.p[o + 1] = py + dy; this.p[o + 2] = pz + dz; }
    }
  }

  /** @private */
  splat(x, y, z, nx, ny, nz, vx, vy, vz, r) {
    if (this.nSplats >= this.splats.length) return;
    const s = this.splats[this.nSplats++];
    const sp = Math.hypot(vx, vy, vz), vn = Math.abs(vx * nx + vy * ny + vz * nz);
    // spreading diameter ~ 2r·(We)^¼ with We = ρ v² 2r / σ (σ ≈ 0.056 N/m for blood)
    const we = (1060 * sp * sp * 2 * r) / 0.056;
    s.size = Math.min(0.06, 2 * r * Math.max(1.5, Math.pow(we, 0.25)));
    // oblique landing: stretched along the tangential travel, 1/sin(angle) capped
    const tx = vx - (vx * nx + vy * ny + vz * nz) * nx, ty = vy - (vx * nx + vy * ny + vz * nz) * ny, tz = vz - (vx * nx + vy * ny + vz * nz) * nz;
    const tl = Math.hypot(tx, ty, tz);
    s.stretch = sp > 1e-6 ? Math.min(4, sp / Math.max(vn, sp * 0.25)) : 1;
    if (tl > 1e-6) { s.sx = tx / tl; s.sy = ty / tl; s.sz = tz / tl; } else { s.sx = Math.abs(ny) < 0.9 ? 0 : 1; s.sy = Math.abs(ny) < 0.9 ? 1 : 0; s.sz = 0; }
    s.x = x; s.y = y; s.z = z; s.nx = nx; s.ny = ny; s.nz = nz;
    s.seed = this.rand();
  }
}
