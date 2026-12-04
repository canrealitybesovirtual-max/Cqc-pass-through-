// @ts-check
/**
 * The player's punches: each hand's glove is a sphere at the controller's grip, swept frame to frame against the
 * boxer's hitboxes. Pure; allocation-free per frame.
 *
 * - A hit needs the glove to arrive from clear air: after a contact the glove is locked until it has backed off the
 *   struck surface (face / torso) or capsule (limbs) (no scoring by pushing a glove through a body, and a glove resting on the guard never hits).
 * - Impact speed is the approach speed along the surface normal, relative to the moving body (m/s). Below
 *   `MIN_SPEED` a contact is a touch, not a blow, and the glove itself must be driving in (≥ half that): his guard
 *   or head moving into a held glove is not a punch.
 * - The punch type is read from the glove's path in the boxer's frame over the last ~90 ms: rising steeply = uppercut,
 *   mostly sideways = hook, else straight. The hand that threw it is known.
 */

/** Glove sphere radius (m): a 12-16 oz glove is ~13-15 cm across the punching face; the grip sits inside the fist. */
export const GLOVE_R = 0.065;
/** Below this approach speed (m/s) a contact is a touch, not a blow. */
export const MIN_SPEED = 1.2;
/** The glove must back off this far (m) from the struck capsule before it can land again. */
export const RELEASE = 0.03;
/** Faster than this (m/s) is a tracking jump, not a hand. */
export const MAX_SPEED = 20;
const HIST = 8; // frames of path for the punch type

/** @typedef {'straight'|'hook'|'uppercut'} PunchType */

/**
 * Classify a punch from its velocity in the boxer's frame.
 * @param {number} fwd speed toward the boxer @param {number} side speed across him (either way) @param {number} up speed upward
 * @returns {PunchType}
 */
export function punchType(fwd, side, up) {
  const h = Math.hypot(fwd, side);
  if (up > 0.9 * h && up > 1) return 'uppercut';
  if (Math.abs(side) > 0.8 * Math.max(fwd, 0)) return 'hook';
  return 'straight';
}

export class Glove {
  /** @param {0|1} hand 0 left, 1 right */
  constructor(hand) {
    this.hand = hand;
    this.has = false;
    this.p = new Float64Array(3);
    this.prev = new Float64Array(3);
    /** Ring of recent velocities (m/s), for the punch type. */
    this.hv = new Float64Array(HIST * 3);
    this.hi = 0;
    /** Capsule the glove last struck (locked until it backs off), or -1. */
    this.lock = -1;
  }

  /**
   * @param {ArrayLike<number>|null} grip column-major 4×4 grip pose in world space, or null when not tracked
   * @param {number} dt
   */
  track(grip, dt) {
    if (!grip) { this.has = false; return; }
    this.prev[0] = this.p[0]; this.prev[1] = this.p[1]; this.prev[2] = this.p[2];
    this.p[0] = grip[12]; this.p[1] = grip[13]; this.p[2] = grip[14];
    // tracking regained or a jump no hand can make (> 20 m/s; a pro's punch peaks ~12 m/s): no path this frame
    if (!this.has || Math.hypot(this.p[0] - this.prev[0], this.p[1] - this.prev[1], this.p[2] - this.prev[2]) > MAX_SPEED * (dt > 1e-4 ? dt : 1 / 72)) {
      this.prev.set(this.p); this.has = true; this.hv.fill(0); this.lock = -1;
    }
    const k = (this.hi = (this.hi + 1) % HIST) * 3, idt = dt > 1e-4 ? 1 / dt : 72;
    this.hv[k] = (this.p[0] - this.prev[0]) * idt; this.hv[k + 1] = (this.p[1] - this.prev[1]) * idt; this.hv[k + 2] = (this.p[2] - this.prev[2]) * idt;
  }
}

/** One blow, reused. */
export class Blow {
  constructor() {
    this.hand = 0; this.capsule = -1; this.region = '';
    /** @type {PunchType} */ this.type = 'straight';
    this.speed = 0; // approach speed (m/s)
    this.x = 0; this.y = 0; this.z = 0; this.nx = 0; this.ny = 0; this.nz = 0; // contact point and outward normal
    this.vx = 0; this.vy = 0; this.vz = 0; // glove velocity relative to the body (m/s)
  }
}

export class Strike {
  /** @param {import('./Hitboxes.js').Hitboxes} hb */
  constructor(hb) {
    this.hb = hb;
    this.gloves = [new Glove(0), new Glove(1)];
    this.blow = new Blow();
    /** Contacts too slow to be blows, this frame (count; for touch feedback). */
    this.touches = 0;
  }

  /**
   * Sweep one glove; a Blow (reused) when it lands, else null. Call after `hb.update` and `glove.track` this frame.
   * @param {0|1} hand
   * @param {number} fx @param {number} fz the boxer's facing (unit, horizontal)
   */
  test(hand, fx, fz) {
    const g = this.gloves[hand], hb = this.hb;
    if (!g.has || !hb.has) return null;
    if (g.lock >= 0) {
      if (hb.contactGap(g.lock, g.p[0], g.p[1], g.p[2], GLOVE_R) < RELEASE) return null;
      g.lock = -1;
    }
    // anything the glove already rests in or on is not a new contact
    const skip = hb.touching(g.prev[0], g.prev[1], g.prev[2], GLOVE_R, 0);
    const h = hb.sweep(g.prev[0], g.prev[1], g.prev[2], g.p[0], g.p[1], g.p[2], GLOVE_R, skip);
    if (!h) return null;
    g.lock = h.capsule;
    const speed = -(h.vx * h.nx + h.vy * h.ny + h.vz * h.nz);
    // and the glove itself must be driving in: his hand or head swinging into a held glove is his motion, not a punch
    const k = g.hi * 3, own = -(g.hv[k] * h.nx + g.hv[k + 1] * h.ny + g.hv[k + 2] * h.nz);
    if (speed < MIN_SPEED || own < MIN_SPEED * 0.5) { this.touches++; return null; }
    // punch type from the recent path (mean velocity), in the boxer's frame: toward him is -facing
    let vx = 0, vy = 0, vz = 0;
    for (let i = 0; i < HIST; i++) { vx += g.hv[i * 3]; vy += g.hv[i * 3 + 1]; vz += g.hv[i * 3 + 2]; }
    vx /= HIST; vy /= HIST; vz /= HIST;
    const fwd = -(vx * fx + vz * fz), side = vx * -fz + vz * fx;
    const b = this.blow;
    b.hand = hand; b.capsule = h.capsule; b.region = hb.regions[h.capsule]; b.type = punchType(fwd, side, vy);
    b.speed = speed;
    b.x = h.x; b.y = h.y; b.z = h.z; b.nx = h.nx; b.ny = h.ny; b.nz = h.nz;
    b.vx = h.vx; b.vy = h.vy; b.vz = h.vz;
    return b;
  }
}
