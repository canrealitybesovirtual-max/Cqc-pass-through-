// @ts-check
/**
 * The body's physical answer to a blow, on top of the mocap: every struck chain (head-neck-spine, or the arm on the
 * guard) gets an angular impulse from the glove's momentum, and each joint swings back on its own spring (the neck's
 * muscles, the trunk's), so no two hits look the same and their size follows the punch. The trunk is pushed too: the
 * root takes the linear momentum (he is knocked back and stumbles), the hips dip on hard shots (the knees give).
 * Pure; allocation-free after construction.
 *
 * Physics (per joint i, rotation vector θ in the joint's parent frame): θ'' = -ω²θ - 2ζωθ' (semi-implicit Euler,
 * sub-stepped under 1/90 s), started by Δθ' = (r × J)·share / I. J = (1 + e) μ v, μ = m_eff·m_t / (m_eff + m_t) the
 * reduced mass of glove and struck part: m_eff ≈ 2.5 kg (fist, forearm and the shoulder behind it; Walilko et al.
 * 2005 report 1.5-3 kg effective punch mass), m_t the part's (head and neck ~6 kg, trunk ~35 kg), e ≈ 0.3. Moments
 * are about each joint (head about the top of the neck ~0.07 kg·m² with the parallel-axis term, trunk segments
 * ~1-3 kg·m²). The neck braces when he sees
 * it coming (stiffer, less swing); dazed, it is loose (softer, less damped: the head lolls).
 */

/** Joints the flinch drives (Mixamo names without the prefix), with spring frequency (Hz), damping ratio, moment (kg·m²), cap (rad). */
export const JOINTS = Object.freeze([
  { name: 'Spine', f: 2.2, z: 0.7, I: 3.2, cap: 0.22 },
  { name: 'Spine1', f: 2.6, z: 0.65, I: 2.2, cap: 0.26 },
  { name: 'Spine2', f: 3.0, z: 0.6, I: 1.5, cap: 0.3 },
  { name: 'Neck', f: 4.2, z: 0.45, I: 0.14, cap: 0.4 },
  { name: 'Head', f: 5.0, z: 0.38, I: 0.07, cap: 0.6 },
  { name: 'LeftArm', f: 3.5, z: 0.55, I: 0.25, cap: 0.6 },
  { name: 'RightArm', f: 3.5, z: 0.55, I: 0.25, cap: 0.6 },
  { name: 'LeftForeArm', f: 4.5, z: 0.5, I: 0.08, cap: 0.7 },
  { name: 'RightForeArm', f: 4.5, z: 0.5, I: 0.08, cap: 0.7 },
]);
export const J_INDEX = Object.freeze(Object.fromEntries(JOINTS.map((j, i) => [j.name, i])));

/** Effective punch mass (kg) and restitution. */
export const M_EFF = 2.5, RESTITUTION = 0.3;
/** Body mass taking the linear push (kg) and how far it can be shoved per blow (m/s). */
const M_BODY = 75, V_ROOT_MAX = 1.1;

export class Flinch {
  constructor() {
    const n = JOINTS.length;
    this.n = n;
    this.th = new Float64Array(n * 3); // rotation vector per joint (parent frame)
    this.w = new Float64Array(n * 3); // angular velocity
    /** Root push velocity (world, horizontal) and the hips' dip (m, spring). */
    this.vx = 0; this.vz = 0;
    this.dip = 0; this.dipV = 0;
    /** 1 = normal; > 1 braced (stiffer); < 1 loose (dazed). */
    this.tone = 1;
  }

  /**
   * Add an angular impulse to joint j: torque-impulse L (world, N·m·s) taken into its parent frame by the 3×3
   * rotation R (column-major world-from-parent, orthonormal), divided by the joint's moment.
   * @param {number} j @param {number} lx @param {number} ly @param {number} lz @param {ArrayLike<number>} R parent world matrix (4×4, any scale)
   * @param {number} share fraction of the impulse this joint takes
   */
  impulse(j, lx, ly, lz, R, share) {
    // parent frame = Rᵀ L (normalise the columns: the rig's matrices carry its scale)
    const sx = Math.hypot(R[0], R[1], R[2]) || 1, sy = Math.hypot(R[4], R[5], R[6]) || 1, sz = Math.hypot(R[8], R[9], R[10]) || 1;
    const k = share / JOINTS[j].I, o = j * 3;
    this.w[o] += ((R[0] * lx + R[1] * ly + R[2] * lz) / sx) * k;
    this.w[o + 1] += ((R[4] * lx + R[5] * ly + R[6] * lz) / sy) * k;
    this.w[o + 2] += ((R[8] * lx + R[9] * ly + R[10] * lz) / sz) * k;
  }

  /** Shove the whole body (world linear impulse, N·s, horizontal) and dip the hips (0..1 of a hard shot). */
  push(jx, jz, dip) {
    this.vx += jx / M_BODY; this.vz += jz / M_BODY;
    const v = Math.hypot(this.vx, this.vz);
    if (v > V_ROOT_MAX) { this.vx *= V_ROOT_MAX / v; this.vz *= V_ROOT_MAX / v; }
    this.dipV -= dip * 1.2; // m/s downward (≈ 4-5 cm at full: the knees give)
  }

  /** Root displacement this frame (world x, z, m); the push bleeds off in ~0.15 s (his feet catch him). */
  rootStep(dt, out) {
    out[0] = this.vx * dt; out[1] = this.vz * dt;
    const k = Math.exp(-dt / 0.15);
    this.vx *= k; this.vz *= k;
    return out;
  }

  /** Current root push speed (m/s). */
  get pushSpeed() { return Math.hypot(this.vx, this.vz); }

  /** @param {number} dt */
  step(dt) {
    const sub = Math.max(1, Math.ceil(dt * 90)), h = dt / sub, tone = this.tone;
    for (let s = 0; s < sub; s++) {
      for (let j = 0; j < this.n; j++) {
        const J = JOINTS[j], om = 2 * Math.PI * J.f * tone, c = 2 * J.z * Math.min(1.2, Math.max(0.5, tone)) * om, o = j * 3;
        for (let a = 0; a < 3; a++) {
          const w = this.w[o + a] + (-om * om * this.th[o + a] - c * this.w[o + a]) * h;
          this.w[o + a] = w;
          this.th[o + a] += w * h;
        }
        // hard stop at the joint's range: what the neck and spine can take
        const m = Math.hypot(this.th[o], this.th[o + 1], this.th[o + 2]);
        if (m > J.cap) { const k = J.cap / m; this.th[o] *= k; this.th[o + 1] *= k; this.th[o + 2] *= k; this.w[o] *= 0.3; this.w[o + 1] *= 0.3; this.w[o + 2] *= 0.3; }
      }
      // the hips' dip: a soft spring (the legs re-straighten in ~0.4 s)
      const om = 2 * Math.PI * 1.6;
      this.dipV += (-om * om * this.dip - 2 * 0.8 * om * this.dipV) * h;
      this.dip += this.dipV * h;
      if (this.dip < -0.12) { this.dip = -0.12; this.dipV = 0; }
    }
  }

  /** Clear (a new fight). */
  reset() { this.th.fill(0); this.w.fill(0); this.vx = this.vz = this.dip = this.dipV = 0; this.tone = 1; }
}

/** Linear impulse (N·s) of a glove at `speed` (m/s) on a part of mass `m` (kg). */
export function impulseOf(speed, m) { return (1 + RESTITUTION) * (M_EFF * m / (M_EFF + m)) * speed; }

/**
 * The chain and shares a blow on a region drives (joint names), and the head's lag (a body blow whips the head the
 * other way relative to the trunk).
 * @param {string} region
 * @returns {{ joints: string[], share: number[], m: number }} (m: the struck part's mass, kg)
 */
export function chainFor(region) {
  switch (region) {
    case 'head': return CH.head;
    case 'neck': return CH.neck;
    case 'chest': return CH.chest;
    case 'abdomen': case 'belly': return CH.belly;
    case 'pelvis': return CH.pelvis;
    case 'upperarm_l': case 'forearm_l': case 'fist_l': return CH.guard_l;
    case 'upperarm_r': case 'forearm_r': case 'fist_r': return CH.guard_r;
    default: return CH.none;
  }
}
const CH = Object.freeze({
  head: { joints: ['Head', 'Neck', 'Spine2', 'Spine1'], share: [1, 0.55, 0.18, 0.08], m: 6 },
  neck: { joints: ['Neck', 'Head', 'Spine2'], share: [1, 0.4, 0.2], m: 8 },
  chest: { joints: ['Spine2', 'Spine1', 'Neck', 'Head'], share: [1, 0.5, -0.25, -0.12], m: 35 },
  belly: { joints: ['Spine1', 'Spine', 'Spine2', 'Head'], share: [1, 0.6, 0.3, -0.1], m: 35 },
  pelvis: { joints: ['Spine', 'Spine1'], share: [1, 0.3], m: 40 },
  guard_l: { joints: ['LeftForeArm', 'LeftArm', 'Head', 'Spine2'], share: [1, 0.6, 0.06, 0.1], m: 4 },
  guard_r: { joints: ['RightForeArm', 'RightArm', 'Head', 'Spine2'], share: [1, 0.6, 0.06, 0.1], m: 4 },
  none: { joints: [], share: [], m: 1 },
});
